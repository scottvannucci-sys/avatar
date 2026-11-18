/* =========================================================================
 * Local AI Companion — ws.js (v0.2)
 * WebSocket transport speaking the gateway envelope protocol.
 *
 * Implements the same transport interface app.js knows from the mock
 * (name / connected / connect / disconnect / interrupt / isRunning) plus:
 *   submitVoiceTurn(blob, mime)   POST /api/turn -> events flow over WS
 *   submitTextTurn(text)          POST /api/turn/text
 *   cancelTurn(turnId)            WS cancel_turn frame
 *   sendHint(obj)                 mute / playback-finished hints
 *
 * Protocol guarantees handled here:
 *  - every server frame is an Envelope; deduped by event id after replay,
 *  - reconnection with bounded exponential backoff (1s..15s, jitter),
 *  - hello{last_seq} triggers server-side replay of missed events,
 *  - audio NEVER travels on this socket (HTTP POST only).
 * ES5 only.
 * ========================================================================= */

var LAC = (typeof LAC !== 'undefined') ? LAC : {};

LAC.ws = (function (u) {
  'use strict';

  var MAX_SEEN = 512;
  var BACKOFF_BASE = 1000, BACKOFF_CAP = 15000;

  function WSTransport(bus, opts) {
    this.bus = bus;
    this.opts = opts || {};
    this.name = 'websocket';
    this.connected = false;
    this._everConnected = false;
    this._ws = null;
    this._attempt = 0;
    this._retryTimer = null;
    this._closedByUs = false;
    this._seen = [];
    this._seenMap = {};
    this._lastSeq = 0;
    this._lastTurnId = null;

    this.deviceId = this.opts.deviceId ||
      (function () {
        try {
          var v = window.localStorage.getItem('lac_device_id');
          if (!v) {
            v = 'fire-hd10-office';
            window.localStorage.setItem('lac_device_id', v);
          }
          return v;
        } catch (e) { return 'fire-hd10-office'; }
      })();
    this.token = this.opts.token ||
      (function () {
        try { return window.localStorage.getItem('lac_token') || ''; }
        catch (e) { return ''; }
      })();
    /* last seen seq persists per device: a RECONNECTING page asks the
     * server to replay the gap; a FRESH page must not (it would inherit
     * the whole session history, stale error states included). */
    this._lastSeq = 0;
    try {
      var lsKey = 'lac_lastseq_' + this.deviceId;
      var saved = parseInt(window.localStorage.getItem(lsKey) || '0', 10);
      if (saved > 0) { this._lastSeq = saved; }
      this._lsKey = lsKey;
    } catch (e) { this._lsKey = null; }
  }

  WSTransport.prototype._url = function () {
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    var host = this.opts.host || location.host;
    var q = '?device=' + encodeURIComponent(this.deviceId) +
            '&type=browser-tablet' +
            '&name=' + encodeURIComponent(this.opts.name || 'Tablet') +
            '&room=' + encodeURIComponent(this.opts.room || 'office');
    if (this.token) { q += '&token=' + encodeURIComponent(this.token); }
    return proto + host + '/ws' + q;
  };

  WSTransport.prototype.connect = function () {
    this._closedByUs = false;
    this._onVisible = this._onVisible.bind(this);
    if (document.addEventListener) {
      document.addEventListener('visibilitychange', this._onVisible);
    }
    this._open();
  };

  WSTransport.prototype.disconnect = function () {
    this._closedByUs = true;
    if (document.removeEventListener) {
      document.removeEventListener('visibilitychange', this._onVisible);
    }
    if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
    this.connected = false;
    if (this._ws) { try { this._ws.close(); } catch (e) {} this._ws = null; }
  };

  WSTransport.prototype._open = function () {
    var self = this;
    if (this._ws) { try { this._ws.close(); } catch (e) {} }
    var ws;
    try {
      ws = new WebSocket(this._url());
    } catch (e) {
      this._scheduleRetry();
      return;
    }
    this._ws = ws;

    ws.onopen = function () {
      self.connected = true;
      self._attempt = 0;
      /* replay only for a resuming client (persisted seq > 0); a fresh
       * page starts clean */
      var hello = { type: 'hello' };
      if (self._lastSeq > 0) { hello.last_seq = self._lastSeq; }
      self._send(hello);
    };

    ws.onmessage = function (ev) {
      var data;
      try { data = JSON.parse(ev.data); } catch (e) { return; }
      if (data && data.type === 'pong') { return; }
      if (data && data.error) {
        if (self.bus) { self.bus.emit('assistant.error', { message: data.error }); }
        return;
      }
      self._onEnvelope(data);
    };

    ws.onclose = function () {
      self.connected = false;
      if (self._closedByUs) { return; }
      if (self._everConnected && self.bus) {
        self.bus.emit('assistant.disconnected', { reason: 'socket closed' });
      }
      self._scheduleRetry();
    };

    ws.onerror = function () { /* onclose follows */ };
  };

  WSTransport.prototype._scheduleRetry = function () {
    if (this._closedByUs || this._retryTimer) { return; }
    var self = this;
    this._attempt += 1;
    var delay = Math.min(BACKOFF_CAP, BACKOFF_BASE * Math.pow(2, this._attempt - 1));
    delay = Math.round(delay * (0.75 + Math.random() * 0.5));   // jitter
    this._retryTimer = setTimeout(function () {
      self._retryTimer = null;
      if (!self._closedByUs) { self._open(); }
    }, delay);
  };

  /* Tablet wake/tab return: retry immediately instead of waiting out a
   * long backoff (visibility change means the user is looking at it). */
  WSTransport.prototype._onVisible = function () {
    if (!document.hidden && !this.connected && !this._closedByUs && this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
      this._open();
    }
  };

  /* mock-interface compatibility */
  WSTransport.prototype.interrupt = function () {
    if (this._lastTurnId) { this.cancelTurn(this._lastTurnId); }
  };
  WSTransport.prototype.isRunning = function () { return false; };

  WSTransport.prototype._send = function (obj) {
    if (this._ws && this._ws.readyState === 1) {
      try { this._ws.send(JSON.stringify(obj)); } catch (e) {}
    }
  };

  /* ---------------- envelopes ---------------- */

  WSTransport.prototype._onEnvelope = function (env) {
    if (!env || !env.event) { return; }
    /* dedupe (replays after reconnect deliver the same ids) */
    if (this._seenMap[env.id]) { return; }
    this._seenMap[env.id] = true;
    this._seen.push(env.id);
    if (this._seen.length > MAX_SEEN) {
      var old = this._seen.splice(0, this._seen.length - MAX_SEEN);
      for (var i = 0; i < old.length; i++) { delete this._seenMap[old[i]]; }
    }
    if (typeof env.seq === 'number' && env.seq > this._lastSeq) {
      this._lastSeq = env.seq;
      if (this._lsKey) {
        try { window.localStorage.setItem(this._lsKey, String(this._lastSeq)); } catch (e) {}
      }
    }
    if (env.turn_id) { this._lastTurnId = env.turn_id; }

    var payload = env.payload || {};
    payload.turn_id = env.turn_id || payload.turn_id;
    if (this.bus) { this.bus.emit(env.event, payload); }
  };

  /* ---------------- turns ---------------- */

  WSTransport.prototype.submitVoiceTurn = function (blob, mime, language) {
    return this._submitTurn(new Blob([blob], { type: mime || 'audio/webm' }), null, language);
  };

  WSTransport.prototype.submitTextTurn = function (text) {
    return this._submitTurn(null, text, null);
  };

  WSTransport.prototype._submitTurn = function (blob, text, language) {
    var self = this;
    var fd = new FormData();
    if (blob) {
      fd.append('audio', blob, 'clip.webm');
      fd.append('language', language || 'en');
    } else if (text) {
      fd.append('text', text);
    } else {
      return;
    }
    this._requestSeq = (this._requestSeq || 0) + 1;
    var requestSeq = this._requestSeq;
    var xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/turn', true);
    if (this.deviceId) { xhr.setRequestHeader('X-Device-Id', this.deviceId); }
    if (this.token) { xhr.setRequestHeader('Authorization', 'Bearer ' + this.token); }
    xhr.onload = function () {
      if (requestSeq !== self._requestSeq) { return; }
      var body = null;
      try { body = JSON.parse(xhr.responseText); } catch (e) {}
      if (xhr.status !== 200 || !body) {
        var msg = (body && body.detail && (body.detail.message || body.detail)) ||
                  ('turn failed (' + xhr.status + ')');
        if (self.bus) {
          self.bus.emit('assistant.error', { message: msg });
          self.bus.emit('assistant.state_changed', { state: 'idle' });
        }
        return;
      }
      if (self.bus) { self.bus.emit('assistant.turn_result', body); }
    };
    xhr.onerror = function () {
      if (requestSeq !== self._requestSeq) { return; }
      if (self.bus) {
        self.bus.emit('assistant.error', { message: 'gateway unreachable' });
        self.bus.emit('assistant.state_changed', { state: 'idle' });
      }
    };
    xhr.send(fd);
  };

  WSTransport.prototype.cancelTurn = function (turnId) {
    if (!turnId) { return; }
    this._send({ type: 'cancel_turn', turn_id: turnId });
  };

  WSTransport.prototype.sendHint = function (hint) {
    this._send({ type: 'hint', hint: hint });
  };

  return {
    WSTransport: WSTransport
  };
})(LAC.util);
