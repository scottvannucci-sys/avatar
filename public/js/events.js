/* =========================================================================
 * Local AI Companion — events.js
 * Transport-independent event interface.
 *
 * EVENT NAMES (the contract for every future backend adapter):
 *   assistant.connected        transport is up, handshake done
 *   assistant.disconnected     transport lost / failed; auto-retry running
 *   assistant.state_changed    { state: 'idle'|'listening'|... }
 *   assistant.transcript       { role:'user'|'assistant', text, partial }
 *   assistant.response         { text }            final assistant text
 *   assistant.audio_started    { source:'mic'|'speech' }
 *   assistant.audio_level      { source:'mic'|'speech', level:0..1 }
 *   assistant.audio_finished   { source:'mic'|'speech' }
 *   assistant.error            { message }
 *   agent.task_started         { id, title }
 *   agent.task_progress        { id, title, progress:0..1, detail }
 *   agent.task_completed       { id, title }
 *   agent.task_failed          { id, title, message }
 *
 * Adapters (see adapters.js) translate real backends into exactly these
 * events; the renderer/UI never learns what transport produced them.
 * ========================================================================= */

var LAC = (typeof LAC !== 'undefined') ? LAC : {};

LAC.events = (function () {
  'use strict';

  var NAMES = [
    'assistant.connected', 'assistant.disconnected', 'assistant.state_changed',
    'assistant.transcript', 'assistant.response', 'assistant.audio_started',
    'assistant.audio_level', 'assistant.audio_finished', 'assistant.error',
    'assistant.audio_segment', 'assistant.audio_segments_done',
    'agent.task_started', 'agent.task_progress', 'agent.task_completed',
    'agent.task_failed'
  ];

  /* Minimal synchronous pub/sub. Handlers receive (data, eventName). */
  function EventBus() {
    this._map = {};   // eventName -> array of handlers
    var i;
    for (i = 0; i < NAMES.length; i++) { this._map[NAMES[i]] = []; }
  }

  EventBus.prototype.on = function (name, handler) {
    if (!this._map[name]) { this._map[name] = []; }
    this._map[name].push(handler);
    return this;
  };

  EventBus.prototype.off = function (name, handler) {
    var list = this._map[name];
    if (!list) { return this; }
    var idx = list.indexOf(handler);
    if (idx >= 0) { list.splice(idx, 1); }
    return this;
  };

  EventBus.prototype.emit = function (name, data) {
    var list = this._map[name];
    if (!list) { return this; }
    /* copy: handlers may unsubscribe during dispatch */
    var snapshot = list.slice();
    for (var i = 0; i < snapshot.length; i++) {
      try {
        snapshot[i](data || {}, name);
      } catch (e) {
        /* one bad handler must never kill the animation loop */
        if (window.console && console.error) {
          console.error('[events] handler failed for ' + name + ':', e);
        }
      }
    }
    return this;
  };

  EventBus.EVENTS = NAMES;

  return {
    EventBus: EventBus,
    NAMES: NAMES
  };
})();
