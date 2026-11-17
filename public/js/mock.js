/* =========================================================================
 * Local AI Companion — mock.js
 * A scripted event generator that plays a full conversation + agent cycle
 * through the transport event contract. v0.1's "backend".
 * ========================================================================= */

var LAC = (typeof LAC !== 'undefined') ? LAC : {};

LAC.mock = (function (u) {
  'use strict';

  /* Scripted scenarios. Each entry: [delaySec, eventName, payload]
   * Delays are relative to the previous step (not absolute). */
  var SCENARIOS = {

    conversation: [
      [0.4, 'assistant.transcript', { role: 'user', text: 'What is the weather looking like tomorrow?' }],
      [1.6, 'assistant.state_changed', { state: 'thinking' }],
      [0.9, 'assistant.transcript', { role: 'assistant', text: 'Checking the forecast…', partial: true }],
      [2.4, 'assistant.response', { text: 'Tomorrow looks mild — 21 degrees with light cloud in the morning and clear skies by the afternoon. A good day for the terrace.' }],
      [0.3, 'assistant.state_changed', { state: 'speaking' }],
      [0.2, 'assistant.transcript', { role: 'assistant', text: 'Tomorrow looks mild — 21 degrees with light cloud in the morning and clear skies by the afternoon. A good day for the terrace.' }]
      /* no scripted audio_finished / idle here: the audio service owns
       * speech end (TTS onend or murmur expiry) and the app returns to
       * idle from the audio_finished event — real speech duration wins */
    ],

    agent: [
      [0.3, 'assistant.state_changed', { state: 'thinking' }],
      [1.8, 'agent.task_started', { id: 'task-1', title: 'Evening routine' }],
      [0.6, 'assistant.state_changed', { state: 'executing' }],
      [1.4, 'agent.task_progress', { id: 'task-1', title: 'Evening routine', progress: 0.15, detail: 'Querying Home Assistant…' }],
      [2.0, 'agent.task_progress', { id: 'task-1', title: 'Evening routine', progress: 0.45, detail: 'Dimming living room lights' }],
      [2.2, 'agent.task_progress', { id: 'task-1', title: 'Evening routine', progress: 0.72, detail: 'Setting thermostat to 21°' }],
      [2.0, 'agent.task_progress', { id: 'task-1', title: 'Evening routine', progress: 0.94, detail: 'Locking the back door' }],
      [1.4, 'agent.task_completed', { id: 'task-1', title: 'Evening routine' }],
      [0.4, 'assistant.response', { text: 'Evening routine complete — lights dimmed, thermostat at 21 degrees, and the back door is locked.' }],
      [0.2, 'assistant.state_changed', { state: 'speaking' }],
      [0.2, 'assistant.transcript', { role: 'assistant', text: 'Evening routine complete — lights dimmed, thermostat at 21 degrees, and the back door is locked.' }]
    ],

    connect: [
      [0.5, 'assistant.connected', { server: 'mock-gateway', version: '0.1.0' }]
      /* no state_changed here: the avatar boots idle and the connected
       * handler already recovers from error — emitting idle at ~0.9s
       * raced against ?state= demo overrides. */
    ],

    fail: [
      [0.8, 'assistant.disconnected', { reason: 'socket closed' }],
      [1.0, 'assistant.error', { message: 'Connection to gateway lost — retrying…' }],
      [4.0, 'assistant.connected', { server: 'mock-gateway', version: '0.1.0', recovered: true }],
      [0.4, 'assistant.state_changed', { state: 'idle' }]
    ]
  };

  function MockTransport(bus) {
    this.bus = bus;
    this._timers = [];
    this._running = false;
    this.name = 'mock';
    this.connected = false;
  }

  MockTransport.prototype.connect = function () {
    var self = this;
    this.play('connect');
    this.connected = true;
  };

  MockTransport.prototype.disconnect = function () {
    this.clear();
    this.connected = false;
  };

  MockTransport.prototype.clear = function () {
    for (var i = 0; i < this._timers.length; i++) {
      clearTimeout(this._timers[i]);
    }
    this._timers.length = 0;
    this._running = false;
  };

  /* Play a named scenario; emits its events on schedule. */
  MockTransport.prototype.play = function (name) {
    this.clear();
    var script = SCENARIOS[name];
    if (!script) { return; }
    this._running = true;
    var t = 0;
    for (var i = 0; i < script.length; i++) {
      var step = script[i];
      t += step[0];
      this._schedule(t * 1000, step[1], step[2]);
    }
    var self = this;
    this._schedule(t * 1000 + 50, '__done__', { scenario: name, onDone: function () { self._running = false; } });
  };

  MockTransport.prototype.isRunning = function () { return this._running; };

  /* Interrupt everything and hand control back to the caller (PTT press
   * during playback etc.). */
  MockTransport.prototype.interrupt = function () {
    this.clear();
  };

  MockTransport.prototype._schedule = function (ms, name, payload) {
    var self = this;
    var timer = setTimeout(function () {
      if (name === '__done__') {
        if (payload && payload.onDone) { payload.onDone(); }
        return;
      }
      self.bus.emit(name, payload);
    }, ms);
    this._timers.push(timer);
  };

  MockTransport.SCENARIOS = SCENARIOS;

  return {
    MockTransport: MockTransport,
    SCENARIOS: SCENARIOS
  };
})(LAC.util);
