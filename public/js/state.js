/* =========================================================================
 * Local AI Companion — state.js
 * Avatar state machine. States: IDLE, LISTENING, THINKING, SPEAKING,
 * EXECUTING, ERROR. Transitions are time-blended (no hard cuts): the
 * renderer receives a weighted mix of the current and previous state
 * profiles, so every animation parameter morphs smoothly.
 * ========================================================================= */

var LAC = (typeof LAC !== 'undefined') ? LAC : {};

LAC.state = (function (u) {
  'use strict';

  var ORDER = ['idle', 'listening', 'thinking', 'speaking', 'executing', 'error'];

  /* Per-state animation profile. Every field is blended during transitions.
   *  hue       dominant hue of core/rings (degrees)
   *  hue2      secondary accent hue
   *  glow      core brightness multiplier
   *  ringSpeed base ring rotation speed multiplier
   *  ringSpread ring radius multiplier
   *  ringDir   +1 normal, -1 reversed rotation
   *  orbit     particle orbit speed multiplier
   *  waveAmp   waveform amplitude multiplier
   *  waveCount number of visible waveform arcs
   *  jitter    energy turbulence amount
   *  breathe   breathing pulse depth
   *  sat       saturation %
   */
  var PROFILES = {
    idle:      { hue: 188, hue2: 262, glow: 0.72, ringSpeed: 0.55, ringSpread: 1.00, ringDir: 1,  orbit: 0.35, waveAmp: 0.30, waveCount: 2, jitter: 0.10, breathe: 1.00, sat: 78 },
    listening: { hue: 184, hue2: 210, glow: 1.05, ringSpeed: 1.10, ringSpread: 1.10, ringDir: 1,  orbit: 0.9,  waveAmp: 1.00, waveCount: 3, jitter: 0.28, breathe: 0.35, sat: 92 },
    thinking:  { hue: 262, hue2: 196, glow: 0.92, ringSpeed: 1.75, ringSpread: 0.94, ringDir: 1,  orbit: 1.9,  waveAmp: 0.35, waveCount: 1, jitter: 0.42, breathe: 0.25, sat: 84 },
    speaking:  { hue: 192, hue2: 258, glow: 1.18, ringSpeed: 0.9,  ringSpread: 1.06, ringDir: -1, orbit: 0.8,  waveAmp: 1.25, waveCount: 3, jitter: 0.30, breathe: 0.15, sat: 95 },
    executing: { hue: 168, hue2: 206, glow: 1.00, ringSpeed: 1.35, ringSpread: 0.97, ringDir: -1, orbit: 1.5,  waveAmp: 0.55, waveCount: 2, jitter: 0.50, breathe: 0.20, sat: 80 },
    error:     { hue: 14,  hue2: 32,  glow: 0.50, ringSpeed: 0.28, ringSpread: 0.90, ringDir: 1,  orbit: 0.18, waveAmp: 0.22, waveCount: 1, jitter: 0.12, breathe: 0.55, sat: 60 }
  };

  function StateMachine(bus) {
    this.bus = bus;
    this.current = 'idle';
    this.previous = 'idle';
    /* blend: 0 = fully previous, 1 = fully current */
    this.blend = 1;
    this.blendDuration = 0.9;   // seconds for a full transition
    this._timeInState = 0;
  }

  StateMachine.ORDER = ORDER;
  StateMachine.PROFILES = PROFILES;

  StateMachine.prototype.set = function (next, opts) {
    if (ORDER.indexOf(next) < 0 || next === this.current) { return false; }
    this.previous = this.current;
    this.current = next;
    var fast = opts && opts.fast;
    this.blend = fast ? 0.35 : 0;          // small carry-over avoids resets
    this.blendDuration = fast ? 0.35 : 0.9;
    this._timeInState = 0;
    /* source:'avatar' marks self-emissions so app.js can apply external
     * state_changed events (mock/adapter) without feeding back a loop. */
    if (this.bus) { this.bus.emit('assistant.state_changed', { state: next, source: 'avatar' }); }
    return true;
  };

  StateMachine.prototype.update = function (dt) {
    this._timeInState += dt;
    if (this.blend < 1) {
      /* smootherstep-ish easing on the blend progress */
      var raw = this.blend + dt / this.blendDuration;
      this.blend = u.clamp(raw, 0, 1);
    }
  };

  /* Blended profile consumed by the renderer each frame.
   * Returns a reused object — do not retain. */
  var _out = {};
  StateMachine.prototype.profile = function () {
    var a = PROFILES[this.previous];
    var b = PROFILES[this.current];
    var t = u.easeInOut(this.blend);
    _out.hue = a.hue + (b.hue - a.hue) * t;
    if (Math.abs(b.hue - a.hue) > 180) {
      /* blend the short way around the hue circle */
      var adj = b.hue > a.hue ? b.hue - 360 : b.hue + 360;
      _out.hue = a.hue + (adj - a.hue) * t;
      if (_out.hue < 0) { _out.hue += 360; }
      if (_out.hue >= 360) { _out.hue -= 360; }
    }
    _out.hue2 = a.hue2 + (b.hue2 - a.hue2) * t;
    _out.glow = a.glow + (b.glow - a.glow) * t;
    _out.ringSpeed = a.ringSpeed + (b.ringSpeed - a.ringSpeed) * t;
    _out.ringSpread = a.ringSpread + (b.ringSpread - a.ringSpread) * t;
    _out.ringDir = t > 0.5 ? b.ringDir : a.ringDir;   // direction flips at midpoint
    _out.orbit = a.orbit + (b.orbit - a.orbit) * t;
    _out.waveAmp = a.waveAmp + (b.waveAmp - a.waveAmp) * t;
    _out.waveCount = Math.round(a.waveCount + (b.waveCount - a.waveCount) * t);
    _out.jitter = a.jitter + (b.jitter - a.jitter) * t;
    _out.breathe = a.breathe + (b.breathe - a.breathe) * t;
    _out.sat = a.sat + (b.sat - a.sat) * t;
    _out.name = this.current;
    return _out;
  };

  /* Weight of a given state in the current blend: 1 = fully active.
   * Lets the renderer crossfade audio sources during transitions. */
  StateMachine.prototype.weight = function (name) {
    if (this.current === name) { return this.blend; }
    if (this.previous === name) { return 1 - this.blend; }
    return 0;
  };

  return {
    StateMachine: StateMachine
  };
})(LAC.util);
