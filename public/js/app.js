/* =========================================================================
 * Local AI Companion — app.js
 * The conductor: wires bus ↔ state machine ↔ avatar ↔ audio ↔ transport,
 * owns the HUD (status, transcript, task chip, PTT, mute, fullscreen),
 * keyboard shortcuts, long-press dev panel trigger, and URL params:
 *
 *   ?state=listening|thinking|speaking|executing|error|idle
 *   ?mock=conversation|agent   auto-run a mock scenario
 *   ?dev=1                     open the developer panel
 *   ?kiosk=1                   minimal chrome (for the Fire kiosk)
 *   ?quality=3|2|1             pin render quality
 * ========================================================================= */

var LAC = (typeof LAC !== 'undefined') ? LAC : {};

LAC.app = (function (u) {
  'use strict';

  var app = null;   // singleton instance

  function App() {
    this.clock = 0;
    this.params = parseParams();
    this.waveMic = new Float32Array(96);
    this.waveSpeech = new Float32Array(96);
    this.waveAmb = new Float32Array(96);
    this._transcriptTimer = 0;
    this._taskTimer = 0;
    this._hold = false;
    this._lpTimer = 0;
    this._lpStart = null;
    this._lastResponse = '';
    this._idleTimer = 0;
  }

  /* ---------------- boot ---------------- */

  function parseParams() {
    var out = {};
    var s = window.location.search;
    if (!s) { return out; }
    var parts = s.charAt(0) === '?' ? s.substring(1).split('&') : s.split('&');
    for (var i = 0; i < parts.length; i++) {
      var kv = parts[i].split('=');
      out[decodeURIComponent(kv[0])] = kv.length > 1 ? decodeURIComponent(kv[1]) : true;
    }
    return out;
  }

  App.prototype.boot = function () {
    var canvas = u.el('cv');          // the <canvas>, not the #stage wrapper
    this.bus = new LAC.events.EventBus();
    this.audio = new LAC.audio.AudioService(this.bus);
    this.sm = new LAC.state.StateMachine(this.bus);
    this.avatar = new LAC.avatar.Avatar(canvas);
    this.engine = new LAC.render.Engine(canvas, this.bus);
    /* v0.2: real WebSocket gateway by default; ?mock=1 keeps the scripted
     * demo transport for development (v0.1 rollback path). */
    if (this.params.mock) {
      this.transport = new LAC.mock.MockTransport(this.bus);
    } else {
      this.transport = new LAC.ws.WSTransport(this.bus, {
        deviceId: this.params.device || '',
        token: this.params.token || '',
        name: this.params.name || 'Tablet',
        room: this.params.room || 'office'
      });
    }

    /* quality preset from URL pins the governor */
    if (this.params.quality) {
      this.engine.setQuality(parseInt(this.params.quality, 10) || 3, true);
    }
    this.engine.onQualityChange = function (q) { /* dev panel polls stats */ };

    this.cacheEls();
    this.wireUI();
    this.wireBus();
    this.applyParams();

    var self = this;
    this.engine.start(function (dt, eng) { self.frame(dt, eng); });

    this.transport.connect();
    setTimeout(function () { self.refreshDevStats(); }, 500);
  };

  /* ---------------- frame ---------------- */

  App.prototype.frame = function (dt, eng) {
    this.clock += dt;
    this.sm.update(dt);
    this.audio.update(dt, this.clock);
    this.avatar.setLevels(this.audio.micLevel, this.audio.speechLevel);
    this.fillAmbient();
    this.audio.getWaveform('mic', this.waveMic);
    this.audio.getWaveform('speech', this.waveSpeech);
    this.avatar.render(eng.ctx, eng.w, eng.h, dt, {
      profile: this.sm.profile(),
      sm: this.sm,
      dpr: eng.dpr,
      waveMic: this.waveMic,
      waveSpeech: this.waveSpeech,
      waveAmb: this.waveAmb
    });
    /* transcript fade + task chip timers are cheap; run here */
    if (this._transcriptTimer > 0) {
      this._transcriptTimer -= dt;
      if (this._transcriptTimer <= 0) { this.els.transcript.className = 'faded'; }
    }
  };

  App.prototype.fillAmbient = function () {
    var a = this.waveAmb;
    var t = this.clock;
    for (var i = 0; i < a.length; i++) {
      var f = i / a.length;
      a[i] = 0.30 + 0.22 * Math.sin(t * 0.55 + f * 7.0) * Math.sin(t * 0.23 + f * 3.0);
    }
  };

  /* ---------------- DOM ---------------- */

  App.prototype.cacheEls = function () {
    this.els = {
      dot: u.el('dot'),
      statusLabel: u.el('statusLabel'),
      transcript: u.el('transcript'),
      toast: u.el('toast'),
      task: u.el('task'),
      taskTitle: u.el('taskTitle'),
      taskDetail: u.el('taskDetail'),
      taskBar: u.el('taskBar'),
      ptt: u.el('ptt'),
      muteBtn: u.el('muteBtn'),
      fsBtn: u.el('fsBtn'),
      conn: u.el('conn'),
      stage: u.el('stage')
    };
  };

  App.prototype.applyParams = function () {
    if (this.params.kiosk) { document.body.className += ' kiosk'; }
    if (this.params.state && LAC.state.StateMachine.ORDER.indexOf(this.params.state) >= 0) {
      var self = this;
      /* Pin demo states: external state_changed events (mock scenarios,
       * future gateway) are ignored for the first seconds so a scripted
       * 'idle' can never clobber an explicitly requested demo state. */
      this._pinnedState = this.params.state;
      setTimeout(function () { delete self._pinnedState; }, 6000);
      setTimeout(function () { self.sm.set(self.params.state); }, 900);
    }
    if (this.params.mock === 'conversation') {
      var s1 = this; setTimeout(function () { s1.runConversation(); }, 1400);
    }
    if (this.params.mock === 'agent') {
      var s2 = this; setTimeout(function () { s2.runAgentTask(); }, 1400);
    }
    if (this.params.dev) {
      var s3 = this; setTimeout(function () { s3.openDev(); }, 600);
    }
  };

  /* ---------------- UI events ---------------- */

  App.prototype.wireUI = function () {
    var self = this;

    /* push-to-talk: pointer events where available, touch/mouse otherwise */
    var ptt = this.els.ptt;
    if (window.PointerEvent) {
      attach(ptt, 'pointerdown', function (e) { e.preventDefault(); self.pttDown(); });
      attach(ptt, 'pointerup', function (e) { e.preventDefault(); self.pttUp(); });
      attach(ptt, 'pointercancel', function () { self.pttUp(); });
      attach(ptt, 'pointerleave', function () { if (self._hold) { self.pttUp(); } });
    } else {
      attach(ptt, 'touchstart', function (e) { e.preventDefault(); self.pttDown(); });
      attach(ptt, 'touchend', function (e) { e.preventDefault(); self.pttUp(); });
      attach(ptt, 'touchcancel', function () { self.pttUp(); });
      attach(ptt, 'mousedown', function () { self.pttDown(); });
      attach(ptt, 'mouseup', function () { self.pttUp(); });
    }

    attach(this.els.muteBtn, 'click', function () { self.toggleMute(); });
    attach(this.els.fsBtn, 'click', function () { self.toggleFullscreen(); });

    /* long-press anywhere on the stage opens the dev panel */
    var stage = this.els.stage;
    attach(stage, 'contextmenu', function (e) { e.preventDefault(); });
    var startLP = function (x, y) {
      self._lpStart = { x: x, y: y };
      if (self._lpTimer) { clearTimeout(self._lpTimer); }
      self._lpTimer = setTimeout(function () {
        self._lpTimer = 0;
        self.openDev();
      }, 650);
    };
    var endLP = function () {
      if (self._lpTimer) { clearTimeout(self._lpTimer); self._lpTimer = 0; }
    };
    if (window.PointerEvent) {
      attach(stage, 'pointerdown', function (e) { startLP(e.clientX, e.clientY); });
      attach(stage, 'pointermove', function (e) {
        if (self._lpStart && (Math.abs(e.clientX - self._lpStart.x) > 12 ||
                              Math.abs(e.clientY - self._lpStart.y) > 12)) { endLP(); }
      });
      attach(stage, 'pointerup', endLP);
      attach(stage, 'pointercancel', endLP);
    } else {
      attach(stage, 'touchstart', function (e) {
        var t = e.touches && e.touches[0];
        if (t) { startLP(t.clientX, t.clientY); }
      });
      attach(stage, 'touchmove', endLP);
      attach(stage, 'touchend', endLP);
      attach(stage, 'touchcancel', endLP);
      attach(stage, 'mousedown', function (e) { startLP(e.clientX, e.clientY); });
      attach(stage, 'mouseup', endLP);
    }

    /* kiosk mode: first tap tries fullscreen */
    if (this.params.kiosk) {
      var once = function () {
        try { self.toggleFullscreen(); } catch (e) {}
        window.removeEventListener('touchstart', once);
        window.removeEventListener('mousedown', once);
      };
      window.addEventListener('touchstart', once);
      window.addEventListener('mousedown', once);
    }

    /* keyboard shortcuts (desktop testing) */
    window.addEventListener('keydown', function (e) {
      if (e.target && /input|textarea|select/i.test(e.target.tagName)) { return; }
      var k = e.key || e.keyCode;
      var map = { '1': 'idle', '2': 'listening', '3': 'thinking', '4': 'speaking', '5': 'executing', '6': 'error' };
      if (map[k]) { self.sm.set(map[k]); }
      else if (k === 'd' || k === 'D' || k === '`') { self.toggleDev(); }
      else if (k === 'm' || k === 'M') { self.toggleMute(); }
      else if (k === 'f' || k === 'F') { self.toggleFullscreen(); }
      else if (k === 'c' || k === 'C') { self.runConversation(); }
      else if (k === 'a' || k === 'A') { self.runAgentTask(); }
      else if (k === 'x' || k === 'X') { self.simulateDrop(); }
    });

    function attach(el, ev, fn) {
      if (el.addEventListener) { el.addEventListener(ev, fn, false); }
      else if (el.attachEvent) { el.attachEvent('on' + ev, fn); }
    }
  };

  /* ---------------- bus → UI ---------------- */

  App.prototype.wireBus = function () {
    var self = this;
    var bus = this.bus;

    bus.on('assistant.connected', function (d) {
      self.els.dot.className = 'dot ok';
      u.setText(self.els.statusLabel, d && d.recovered ? 'Reconnected' : 'Connected');
      self.avatar.spawnRipple(188);
      if (self.sm.current === 'error') { self.sm.set('idle'); }
      self.toast(d && d.recovered ? 'Connection restored' : 'Gateway connected', 'ok');
    });

    bus.on('assistant.disconnected', function (d) {
      self.els.dot.className = 'dot bad';
      u.setText(self.els.statusLabel, 'Reconnecting…');
      self.sm.set('error');
      self.avatar.flashError();
    });

    bus.on('assistant.state_changed', function (d) {
      /* Apply external state commands (mock scenarios, future gateway).
       * The avatar's own emissions carry source:'avatar' and are skipped,
       * otherwise set() would feed back into itself forever.
       * ?state= demo pins block external overrides briefly after boot. */
      if (self._pinnedState && d.source !== 'avatar') { return; }
      if (d && d.source !== 'avatar' && d.state && d.state !== self.sm.current) {
        self.sm.set(d.state);
      }
      /* mock mode only: entering speaking speaks the latest scripted reply.
       * The real gateway drives speech via turn_result (audio url or text). */
      if (d.state === 'speaking' && self.transport.name === 'mock' && !self.audio.isSpeaking()) {
        self.audio.speak(self._lastResponse || 'All systems are operating within normal parameters.');
      }
      if (self.devPanel) { self.devPanel.refresh(); }
    });

    bus.on('assistant.audio_finished', function (d) {
      if (d && d.cancelled && d.turn_id && self._progressiveTurn === d.turn_id) {
        self._progressiveTurn = null;
        self.audio.cancelSegmentQueue();
      }
      /* speech really ended (TTS onend / murmur expiry / client playback):
       * stop the envelope and return to idle */
      if (d && d.source === 'speech' && !d.serverOnly) {
        /* Ignore server completion hints while local audio is still playing. */
        if (d.client && self.audio.isSpeaking()) { return; }
        self.audio.stopSpeech(false);
        if (self.sm.current === 'speaking') {
          if (self._idleTimer) { clearTimeout(self._idleTimer); }
          self._idleTimer = setTimeout(function () {
            if (self.sm.current === 'speaking') { self.sm.set('idle'); }
          }, 900);
        }
      }
    });

    /* real gateway: the finished HTTP turn carries transcript + response
     * + (when server TTS is healthy) a playable audio url */
    bus.on('assistant.turn_result', function (body) {
      if (!body) { return; }
        self.toast(
          'TURN DEBUG: progressive=' + body.progressive_audio +
          ' segments=' + body.segment_count +
          ' turn=' + body.turn_id,
          'info'
        );
      if (body.progressive_audio) {
        /* HTTP recovery: WS events can be missed during tablet reconnect. */
        if (body.turn_id && self._progressiveCompletedTurn !== body.turn_id) {
          var count = Number(body.segment_count);
          if (count > 0 && count <= 256) {
            if (self._progressiveTurn !== body.turn_id) {
              self._progressiveTurn = body.turn_id;
              self.audio.beginSegmentQueue(body.turn_id, function () {
                if (self._progressiveTurn !== body.turn_id) { return; }
                self._progressiveCompletedTurn = body.turn_id;
                self._progressiveTurn = null;
                if (self.transport.sendHint) {
                  self.transport.sendHint({ audio_finished: true, turn_id: body.turn_id });
                }
              });
              self.sm.set('speaking');
            }
            for (var i = 0; i < count; i++) {
              var url = '/api/turn/' + encodeURIComponent(body.turn_id) + '/audio/' + i;
              url += '?device=' + encodeURIComponent(self.transport.deviceId || '');
              if (self.transport.token) { url += '&token=' + encodeURIComponent(self.transport.token); }
              self.audio.addSpeechSegment(body.turn_id, i, url);
            }
            self.audio.finishSegmentQueue(body.turn_id, count);
          }
        }
        return;
      }
      if (body.audio_url) {
        var url = body.audio_url;
        var sep = url.indexOf('?') >= 0 ? '&' : '?';
        if (self.transport.deviceId) { url += sep + 'device=' + encodeURIComponent(self.transport.deviceId); }
        if (self.transport.token) { url += '&token=' + encodeURIComponent(self.transport.token); }
        self.sm.set('speaking');
        self.audio.playSpeech(url, function () {
          /* playback actually finished: tell the gateway + return to idle */
          /* playSpeech already emits the local finished event. */
          if (self.transport.sendHint) {
            self.transport.sendHint({ audio_finished: true, turn_id: body.turn_id });
          }
        });
      } else if (body.response) {
        /* Never silently substitute the tablet's browser voice for Qwen. */
        self.toast('Qwen voice unavailable — check gateway TTS logs', 'err');
        self.sm.set('idle');
      }
    });

    bus.on('assistant.audio_segment', function (d) {
      if (!d || !d.turn_id || !d.url) { return; }
      /* Index zero begins a new queue; never revive an old turn via replay. */
      if (d.index === 0) {
        if (self._progressiveTurn === d.turn_id || self._progressiveCompletedTurn === d.turn_id) { return; }
        self._progressiveTurn = d.turn_id;
        self.audio.beginSegmentQueue(d.turn_id, function () {
          if (self._progressiveTurn !== d.turn_id) { return; }
          self._progressiveCompletedTurn = d.turn_id;
          self._progressiveTurn = null;
          if (self.transport.sendHint) {
            self.transport.sendHint({ audio_finished: true, turn_id: d.turn_id });
          }
        });
        self.sm.set('speaking');
      }
      if (self._progressiveTurn !== d.turn_id) { return; }
      var url = d.url;
      url += (url.indexOf('?') >= 0 ? '&' : '?') +
        'device=' + encodeURIComponent(self.transport.deviceId || '');
      if (self.transport.token) { url += '&token=' + encodeURIComponent(self.transport.token); }
      self.audio.addSpeechSegment(d.turn_id, d.index, url);
    });

    bus.on('assistant.audio_segments_done', function (d) {
      if (d && self._progressiveTurn === d.turn_id) {
        self.audio.finishSegmentQueue(d.turn_id, d.count);
      }
    });

    bus.on('assistant.transcript', function (d) {
      if (d.role === 'assistant' && !d.partial) { self._lastResponse = d.text; }
      if (self.params.kiosk) { return; }
      self.addTranscript(d.role, d.text, d.partial);
    });

    bus.on('assistant.response', function (d) {
      self._lastResponse = d.text;
      if (self.params.kiosk) { return; }
      self.addTranscript('assistant', d.text, false);
    });

    bus.on('assistant.error', function (d) {
      self.toast((d && d.message) || 'Error', 'err');
    });

    bus.on('assistant.audio_started', function (d) {
      if (d && d.source === 'mic') { self.els.dot.className = 'dot live'; }
    });

    bus.on('agent.task_started', function (d) {
      self.els.task.className = '';
      u.setText(self.els.taskTitle, (d && d.title) || 'Task');
      u.setText(self.els.taskDetail, 'starting…');
      self.els.taskBar.style.width = '4%';
      self.els.task.className = '';
      self.avatar.setProgress(0.02);
      self.sm.set('executing');
    });

    bus.on('agent.task_progress', function (d) {
      var p = u.clamp(d && d.progress != null ? d.progress : 0, 0, 1);
      u.setText(self.els.taskDetail, (d && d.detail) || '');
      self.els.taskBar.style.width = Math.round(4 + 96 * p) + '%';
      self.avatar.setProgress(p);
    });

    bus.on('agent.task_completed', function (d) {
      u.setText(self.els.taskDetail, 'complete');
      self.els.taskBar.style.width = '100%';
      self.avatar.setProgress(1);
      self.avatar.spawnRipple(168);
      if (self._taskTimer) { clearTimeout(self._taskTimer); }
      self._taskTimer = setTimeout(function () {
        self.els.task.className = 'hidden';
        self.avatar.setProgress(-1);
      }, 1100);
    });

    bus.on('agent.task_failed', function (d) {
      u.setText(self.els.taskDetail, 'failed: ' + ((d && d.message) || 'unknown error'));
      self.els.task.className = 'failed';
      self.toast('Agent task failed', 'err');
      if (self._taskTimer) { clearTimeout(self._taskTimer); }
      self._taskTimer = setTimeout(function () {
        self.els.task.className = 'hidden';
        self.avatar.setProgress(-1);
        if (self.sm.current === 'executing') { self.sm.set('idle'); }
      }, 1800);
    });
  };

  /* ---------------- interactions ---------------- */

  App.prototype.pttDown = function () {
    if (this._hold) { return; }
    if (this.audio.isMuted()) {
      this.toast('Microphone is muted', 'err');
      return;
    }
    this._hold = true;
    this.els.ptt.className = 'active';
    this.audio.unlockAudio();         // first-gesture audio unlock (Silk/mobile)
    this._progressiveTurn = null;
    this.audio.cancelSegmentQueue();
    this.audio.stopSpeech(true);      // cancel any playing speech (TTS too)
    this.transport.interrupt();       // cancels an active gateway turn, if any
    if (!this.audio.micAvailable() && !this.audio.micFailed()) {
      var self = this;
      this.audio.enableRealMic(function () {
        /* permission resolved while the hold is active: start recording now */
        if (self._hold && !self._recording && self.audio.startRecording()) {
          self._recording = true;
        }
      });
    }
    var recording = this.audio.micAvailable() && this.audio.startRecording();
    this._recording = recording;
    this.audio.setPushHold(true);
    this.sm.set('listening', { fast: true });
    this.bus.emit('assistant.audio_started', { source: 'mic' });
  };

  App.prototype.pttUp = function () {
    if (!this._hold) { return; }
    this._hold = false;
    this.els.ptt.className = '';
    /* the RELEASE is the last gesture before the answer plays (~10s later):
     * renew the audio lease here so it is as fresh as possible for Silk */
    this.audio.unlockAudio();
    this.audio.setPushHold(false);
    this.bus.emit('assistant.audio_finished', { source: 'mic' });

    if (this._recording) {
      this._recording = false;
      var self = this;
      this.audio.stopRecording(function (blob, mime) {
        if (blob && self.transport.submitVoiceTurn) {
          self.sm.set('thinking', { fast: true });
          self.transport.submitVoiceTurn(blob, mime);
        } else {
          self.toast('No audio captured — check microphone', 'err');
          if (self.sm.current === 'listening') { self.sm.set('idle'); }
        }
      });
      return;
    }
    /* no recording (real transport): back to idle unless a turn is live */
    if (this.transport.name === 'mock') {
      if (!this.transport.isRunning()) { this.transport.play('conversation'); }
    } else if (this.sm.current === 'listening') {
      this.sm.set('idle');
    }
  };

  App.prototype.toggleMute = function () {
    var muted = !this.audio.isMuted();
    this.audio.setMuted(muted);
    this.els.muteBtn.className = muted ? 'hbtn muted' : 'hbtn';
    this.toast(muted ? 'Microphone muted' : 'Microphone live', muted ? 'err' : 'ok');
    if (this.transport.sendHint) { this.transport.sendHint({ muted: muted }); }
    if (muted && this._hold) { this.pttUp(); }
    if (this.devPanel) { this.devPanel.refresh(); }
  };

  App.prototype.toggleFullscreen = function () {
    var d = document.documentElement;
    var req = d.requestFullscreen || d.webkitRequestFullscreen || d.mozRequestFullScreen;
    var exit = document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen;
    var active = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement;
    if (!req) { this.toast('Fullscreen not supported here', 'err'); return; }
    try {
      if (!active) { req.call(d); } else if (exit) { exit.call(document); }
    } catch (e) { this.toast('Fullscreen blocked', 'err'); }
  };

  /* ---------------- transcript / toast ---------------- */

  App.prototype.addTranscript = function (role, text, partial) {
    var box = this.els.transcript;
    box.className = '';
    this._transcriptTimer = 7;
    var line = document.createElement('div');
    line.className = 'tl ' + (role === 'user' ? 'user' : 'bot') + (partial ? ' partial' : '');
    line.textContent = text;
    box.appendChild(line);
    while (box.children.length > 7) { box.removeChild(box.firstChild); }
    box.scrollTop = box.scrollHeight;
  };

  App.prototype.toast = function (msg, cls) {
    var box = this.els.toast;
    var t = document.createElement('div');
    t.className = 't ' + (cls || '');
    t.textContent = msg;
    box.appendChild(t);
    while (box.children.length > 3) { box.removeChild(box.firstChild); }
    setTimeout(function () {
      if (t.parentNode) { t.parentNode.removeChild(t); }
    }, 3400);
  };

  /* ---------------- mock scenario controls ---------------- */

  App.prototype.runConversation = function () {
    this.transport.interrupt();
    if (this.audio.isSpeaking()) { this.audio.stopSpeech(false); }
    this.transport.play('conversation');
  };

  App.prototype.runAgentTask = function () {
    this.transport.interrupt();
    if (this.audio.isSpeaking()) { this.audio.stopSpeech(false); }
    this.transport.play('agent');
  };

  App.prototype.devSpeechBurst = function () {
    /* speak BEFORE flipping state: the state_changed handler skips
     * re-speaking when audio is already active */
    this.audio.speak('All systems are operating within normal parameters.');
    if (this.sm.current !== 'error') { this.sm.set('speaking'); }
  };

  App.prototype.simulateDrop = function () {
    var self = this;
    this.transport.interrupt();
    this.bus.emit('assistant.disconnected', { reason: 'simulated' });
    this.toast('Simulating connection loss…', 'err');
    setTimeout(function () {
      self.bus.emit('assistant.connected', { server: 'mock-gateway', recovered: true });
    }, 3200);
  };

  App.prototype.setTransportState = function (connected) {
    if (connected) {
      this.bus.emit('assistant.connected', { server: 'mock-gateway', recovered: true });
    } else {
      this.bus.emit('assistant.disconnected', { reason: 'simulated' });
    }
  };

  /* ---------------- dev panel bridge ---------------- */

  App.prototype.stats = function () {
    return {
      fps: this.engine.fps,
      frameMs: this.engine.frameMs,
      quality: this.engine.quality,
      qualityManual: this.engine.qualityManual,
      dpr: this.engine.dpr,
      w: this.engine.w,
      h: this.engine.h,
      state: this.sm.current,
      transport: this.transport.name,
      device: this.transport.deviceId || '',
      connected: this.transport.connected,
      micReal: this.audio.micAvailable(),
      micSim: this.audio.isSimulated(),
      muted: this.audio.isMuted(),
      speaking: this.audio.isSpeaking()
    };
  };

  App.prototype.openDev = function () {
    if (!this.devPanel) { this.devPanel = LAC.dev.create(this); }
    this.devPanel.open();
  };
  App.prototype.closeDev = function () {
    if (this.devPanel) { this.devPanel.close(); }
  };
  App.prototype.toggleDev = function () {
    if (!this.devPanel) { this.openDev(); return; }
    this.devPanel.toggle();
  };
  App.prototype.refreshDevStats = function () {
    if (this.devPanel) { this.devPanel.refresh(); }
  };

  /* ---------------- bootstrapping ---------------- */

  function boot() {
    if (app) { return app; }
    app = new App();
    app.boot();
    return app;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  /* public API (used by dev panel + tests) */
  return {
    ready: function () { return app; },
    instance: function () { return app; }
  };
})(LAC.util);
