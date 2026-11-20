#!/usr/bin/env python3
"""Safely add adaptive buffering to the existing Avatar progressive audio queue."""
from pathlib import Path
import re, shutil, datetime, sys
p=Path('public/js/audio.js')
if not p.is_file(): sys.exit('Run from ~/avatar; public/js/audio.js not found')
s=p.read_text()
start='  /* Progressive WAV playback: the last segment alone completes the turn. */'
end='  AudioService.prototype.stopSpeech = function ('
a=s.find(start)
b=s.find(end,a)
if a<0 or b<0: sys.exit('Expected queue boundaries not found; no changes made')
old=s[a:b]
expected=['beginSegmentQueue','cancelSegmentQueue','addSpeechSegment','finishSegmentQueue','_pumpSegmentQueue']
for name in expected:
    if old.count('AudioService.prototype.'+name+' = function')!=1:
        sys.exit('Unexpected queue implementation for '+name+'; no changes made')
if 'adaptive startup buffer' in old: sys.exit('Adaptive buffering appears already installed')
replacement='''  /* Progressive WAV playback with adaptive startup buffering.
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

'''
# The original pasted command output stops before the end of the pump method;
# actual file is expected to include its closing brace and stopSpeech method.
backup=p.with_name('audio.js.backup-'+datetime.datetime.now().strftime('%Y%m%d-%H%M%S'))
shutil.copy2(p,backup)
p.write_text(s[:a]+replacement+s[b:])
print('Backup:',backup)
print('Updated:',p)
