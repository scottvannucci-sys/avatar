/* =========================================================================
 * Local AI Companion — dev.js
 * Hidden developer panel. Opens via long-press on the stage, the ` key,
 * or D. Lets you drive everything without a backend.
 * ========================================================================= */

var LAC = (typeof LAC !== 'undefined') ? LAC : {};

LAC.dev = (function (u) {
  'use strict';

  function create(app) {
    var panel = null;
    var statsTimer = null;

    function build() {
      panel = document.createElement('div');
      panel.id = 'devPanel';
      panel.innerHTML =
        '<div class="devhead"><span>DEVELOPER</span>' +
        '<button id="devClose" type="button">✕</button></div>' +

        '<div class="devsec">Avatar state</div>' +
        '<div class="devrow" id="devStates"></div>' +

        '<div class="devsec">Scenarios</div>' +
        '<div class="devrow">' +
        '<button type="button" id="devConv">Voice conversation</button>' +
        '<button type="button" id="devAgent">Agent task</button>' +
        '<button type="button" id="devDrop">Connection drop</button>' +
        '</div>' +

        '<div class="devsec">Microphone simulation</div>' +
        '<div class="devrow"><label class="devcheck">' +
        '<input type="checkbox" id="devMicSim"><span>Force simulated mic</span></label></div>' +
        '<input type="range" id="devMicLevel" min="0" max="100" value="40">' +
        '<div class="devrow meter"><span>MIC</span><div class="meterbar"><i id="devMicMeter"></i></div></div>' +
        '<div class="devrow meter"><span>SPK</span><div class="meterbar"><i id="devSpkMeter"></i></div></div>' +
        '<div class="devrow">' +
        '<button type="button" id="devSpeak">Simulate speech burst</button>' +
        '</div>' +
        '<div class="devrow"><label class="devcheck">' +
        '<input type="checkbox" id="devSpeechSound"><span>Audible speech synth</span></label></div>' +

        '<div class="devsec">Rendering</div>' +
        '<div class="devrow" id="devQual"></div>' +
        '<div class="devstats" id="devStats">—</div>' +

        '<div class="devsec">Connection</div>' +
        '<div class="devrow">' +
        '<button type="button" id="devDisc">Disconnect</button>' +
        '<button type="button" id="devConn">Reconnect</button>' +
        '</div>' +

        '<div class="devhint">Keys: 1–6 state · C conversation · A agent · ' +
        'X drop · M mute · F fullscreen · D / ` this panel</div>';

      document.body.appendChild(panel);

      /* state buttons */
      var states = LAC.state.StateMachine.ORDER;
      var holder = document.getElementById('devStates');
      for (var i = 0; i < states.length; i++) {
        var b = document.createElement('button');
        b.type = 'button';
        b.setAttribute('data-state', states[i]);
        b.textContent = states[i].toUpperCase();
        holder.appendChild(b);
      }
      holder.onclick = function (e) {
        var t = e.target;
        if (t && t.getAttribute && t.getAttribute('data-state')) {
          app.sm.set(t.getAttribute('data-state'));
          refresh();
        }
      };

      /* quality buttons */
      var qh = document.getElementById('devQual');
      var qlabels = ['1 · minimal', '2 · balanced', '3 · full'];
      for (var q = 1; q <= 3; q++) {
        var qb = document.createElement('button');
        qb.type = 'button';
        qb.setAttribute('data-q', q);
        qb.textContent = qlabels[q - 1];
        qh.appendChild(qb);
      }
      qh.onclick = function (e) {
        var t = e.target;
        if (t && t.getAttribute && t.getAttribute('data-q')) {
          app.engine.setQuality(parseInt(t.getAttribute('data-q'), 10), true);
          refresh();
        }
      };

      /* scenario buttons */
      document.getElementById('devConv').onclick = function () { app.runConversation(); };
      document.getElementById('devAgent').onclick = function () { app.runAgentTask(); };
      document.getElementById('devDrop').onclick = function () { app.simulateDrop(); };
      document.getElementById('devSpeak').onclick = function () {
        app.devSpeechBurst();
      };

      /* mic sim */
      var sim = document.getElementById('devMicSim');
      var level = document.getElementById('devMicLevel');
      sim.onchange = function () {
        app.audio.setDevMicSim(sim.checked);
        refresh();
      };
      level.oninput = function () {
        app.audio.setDevMicLevel(parseInt(level.value, 10) / 100);
      };
      if (app.audio.isSimulated()) { sim.checked = true; }

      /* audible speech synth */
      var ssound = document.getElementById('devSpeechSound');
      ssound.checked = app.audio.isSpeechSound();
      ssound.onchange = function () {
        app.audio.setSpeechSound(ssound.checked);
      };

      document.getElementById('devDisc').onclick = function () { app.setTransportState(false); };
      document.getElementById('devConn').onclick = function () { app.setTransportState(true); };
      document.getElementById('devClose').onclick = function () { close(); };
    }

    function open() {
      if (!panel) { build(); }
      panel.className = 'open';
      refresh();
      if (!statsTimer) {
        statsTimer = setInterval(refresh, 500);
      }
    }

    function close() {
      if (panel) { panel.className = ''; }
      if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
    }

    function toggle() {
      if (panel && panel.className === 'open') { close(); } else { open(); }
    }

    function refresh() {
      if (!panel || panel.className !== 'open') { return; }
      var s = app.stats();

      /* highlight active state + quality */
      var holder = document.getElementById('devStates');
      var kids = holder.children;
      for (var i = 0; i < kids.length; i++) {
        kids[i].className = kids[i].getAttribute('data-state') === s.state ? 'on' : '';
      }
      var qh = document.getElementById('devQual');
      for (var j = 0; j < qh.children.length; j++) {
        qh.children[j].className = parseInt(qh.children[j].getAttribute('data-q'), 10) === s.quality ? 'on' : '';
      }

      u.setText('devStats',
        'FPS ' + s.fps + ' · frame ' + u.fmtMs(s.frameMs) +
        ' · DPR ' + s.dpr.toFixed(2) + ' · ' + s.w + '×' + s.h +
        (s.qualityManual ? ' · pinned' : ' · auto'));

      var mm = document.getElementById('devMicMeter');
      var sm2 = document.getElementById('devSpkMeter');
      if (mm) { mm.style.width = Math.round(app.audio.micLevel * 100) + '%'; }
      if (sm2) { sm2.style.width = Math.round(app.audio.speechLevel * 100) + '%'; }
    }

    return { open: open, close: close, toggle: toggle, refresh: refresh };
  }

  return { create: create };
})(LAC.util);
