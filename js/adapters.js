/* =========================================================================
 * Local AI Companion — adapters.js
 * Adapter interfaces for the FUTURE backend. v0.1 ships only the
 * MockTransport (js/mock.js); these stubs define the exact shape real
 * integrations must implement so the visual layer never changes.
 *
 *   WebSocketAdapter  — Ubuntu voice gateway (phase 2)
 *   HttpPollAdapter   — simple REST fallback
 *   WhisperAdapter    — POST mic audio -> transcript (faster-whisper)
 *   TTSAdapter        — POST text -> speech audio URL (Piper / Kokoro)
 *   ULAAdapter        — GLM-5.3-Flash via the ULA agent harness
 *   CENAAdapter       — continual-learning progress reporting
 *   HomeAssistantAdapter — smart-home tool execution (via ULA)
 *
 * NOTHING HERE IS CALLED AT RUNTIME YET. No real API schemas are assumed —
 * each adapter documents its integration point with TODO markers.
 * ========================================================================= */

var LAC = (typeof LAC !== 'undefined') ? LAC : {};

LAC.adapters = (function () {
  'use strict';

  /* Every transport implements: connect(), disconnect(), name, connected.
   * It communicates ONLY by emitting the contract events on the bus. */

  function WebSocketAdapter(bus, opts) {
    this.bus = bus;
    this.url = opts && opts.url;
    this.name = 'websocket';
    this.connected = false;
    this._ws = null;
    this._retryMs = (opts && opts.retryMs) || 3000;
    this._retryTimer = null;
  }

  WebSocketAdapter.prototype.connect = function () {
    var self = this;
    try {
      this._ws = new WebSocket(this.url);
    } catch (e) {
      this._scheduleRetry();
      return;
    }
    this._ws.onopen = function () {
      self.connected = true;
      self.bus.emit('assistant.connected', { server: self.url, transport: 'websocket' });
      self.bus.emit('assistant.state_changed', { state: 'idle' });
    };
    this._ws.onclose = function () {
      if (!self.connected) { return; }   // deliberate disconnect()
      self.connected = false;
      self.bus.emit('assistant.disconnected', { reason: 'socket closed' });
      self._scheduleRetry();
    };
    this._ws.onerror = function () { /* onclose follows */ };
    this._ws.onmessage = function (ev) {
      self._dispatch(ev.data);
    };
  };

  /* Wire format: one JSON object per message, { event: 'assistant.x', data: {...} }
   * or { event: 'agent.x', data: {...} } — i.e. exactly the event contract. */
  WebSocketAdapter.prototype._dispatch = function (raw) {
    var msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    if (msg && msg.event && this.bus._map[msg.event]) {
      this.bus.emit(msg.event, msg.data || {});
    }
  };

  WebSocketAdapter.prototype.disconnect = function () {
    if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
    this.connected = false;
    if (this._ws) {
      try { this._ws.close(); } catch (e) {}
      this._ws = null;
    }
  };

  WebSocketAdapter.prototype.send = function (event, data) {
    if (this._ws && this._ws.readyState === 1) {
      this._ws.send(JSON.stringify({ event: event, data: data || {} }));
    }
  };

  WebSocketAdapter.prototype._scheduleRetry = function () {
    var self = this;
    if (this._retryTimer) { return; }
    this._retryTimer = setTimeout(function () {
      self._retryTimer = null;
      self.connect();
    }, this._retryMs);
  };

  /* ------------------------------------------------------------------ */

  function HttpPollAdapter(bus, opts) {
    this.bus = bus;
    this.baseUrl = (opts && opts.baseUrl) || '';
    this.name = 'http';
    this.connected = false;
    this._timer = null;
    this._pollMs = (opts && opts.pollMs) || 1500;
  }

  HttpPollAdapter.prototype.connect = function () {
    var self = this;
    this._poll();
    function pollLoop() {
      self._timer = setTimeout(function () { self._poll(); pollLoop(); }, self._pollMs);
    }
  };

  /* GET {base}/events?since=N  ->  [{ event, data }] */
  HttpPollAdapter.prototype._poll = function () {
    var self = this;
    var x = new XMLHttpRequest();
    x.open('GET', this.baseUrl + '/events', true);
    x.onreadystatechange = function () {
      if (x.readyState !== 4) { return; }
      if (x.status === 200) {
        if (!self.connected) {
          self.connected = true;
          self.bus.emit('assistant.connected', { server: self.baseUrl, transport: 'http' });
        }
        try {
          var list = JSON.parse(x.responseText);
          for (var i = 0; i < list.length; i++) {
            if (list[i].event && self.bus._map[list[i].event]) {
              self.bus.emit(list[i].event, list[i].data || {});
            }
          }
        } catch (e) { /* ignore malformed */ }
      } else if (self.connected) {
        self.connected = false;
        self.bus.emit('assistant.disconnected', { reason: 'HTTP ' + x.status });
      }
    };
    try { x.send(); } catch (e) {}
  };

  HttpPollAdapter.prototype.disconnect = function () {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this.connected = false;
  };

  /* ------------------------------------------------------------------ */

  /* Speech-to-text: POST recorded audio, receive { text }.
   * TODO(future): point at faster-whisper on the voice gateway.
   * NOTE: request shape intentionally unspecified until the gateway exists. */
  function WhisperAdapter(opts) {
    this.endpoint = (opts && opts.endpoint) || '/api/stt';
  }

  WhisperAdapter.prototype.transcribe = function (blobOrArrayBuffer, callback) {
    var x = new XMLHttpRequest();
    x.open('POST', this.endpoint, true);
    x.responseType = 'text';
    x.onload = function () {
      var text = '';
      try { text = JSON.parse(x.responseText).text || ''; } catch (e) { text = x.responseText || ''; }
      callback(text, x.status);
    };
    x.onerror = function () { callback('', 0); };
    x.send(blobOrArrayBuffer);
  };

  /* Text-to-speech: POST text, receive an audio URL/blob.
   * TODO(future): point at Piper/Kokoro on the voice gateway. */
  function TTSAdapter(opts) {
    this.endpoint = (opts && opts.endpoint) || '/api/tts';
  }

  TTSAdapter.prototype.synthesize = function (text, callback) {
    var x = new XMLHttpRequest();
    x.open('POST', this.endpoint, true);
    x.responseType = 'blob';
    x.onload = function () {
      if (x.status === 200 && URL && URL.createObjectURL) {
        callback(URL.createObjectURL(x.response), x.status);
      } else {
        callback(null, x.status);
      }
    };
    x.onerror = function () { callback(null, 0); };
    x.send(text);
  };

  /* Conversation / agent harness.
   * TODO(future): GLM-5.3-Flash on the DGX cluster via ULA. The gateway
   * will expose it as transport events, so the avatar needs no direct call. */
  function ULAAdapter(opts) {
    this.endpoint = (opts && opts.endpoint) || '/api/agent';
  }

  /* Continual-learning status (CENA). Consumes agent.task_* events only. */
  function CENAAdapter(opts) {
    this.endpoint = (opts && opts.endpoint) || '/api/cena';
  }

  /* Smart-home execution happens inside the agent harness; this adapter is
   * a placeholder for direct Home Assistant fallback if ever needed. */
  function HomeAssistantAdapter(opts) {
    this.endpoint = (opts && opts.endpoint) || '/api/ha';
  }

  return {
    WebSocketAdapter: WebSocketAdapter,
    HttpPollAdapter: HttpPollAdapter,
    WhisperAdapter: WhisperAdapter,
    TTSAdapter: TTSAdapter,
    ULAAdapter: ULAAdapter,
    CENAAdapter: CENAAdapter,
    HomeAssistantAdapter: HomeAssistantAdapter
  };
})();
