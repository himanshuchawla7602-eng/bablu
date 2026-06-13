/**
 * ALARM CLOCK — app.js
 * Features: real-time clock, multiple alarms, edit/delete,
 *           toggle on/off, alarm sound (Web Audio API),
 *           snooze (5 min), stop, 12/24h format, localStorage.
 *
 * Architecture:
 *   State  → plain JS object, persisted to localStorage
 *   Render → diff-free full re-render of alarm list
 *   Audio  → Web Audio API (no external file needed)
 */

'use strict';

/* ── Constants ───────────────────────────────────────────────── */
const STORAGE_KEY   = 'alarmClock_v1';
const SNOOZE_MS     = 5 * 60 * 1000;   // 5 minutes
const DAY_NAMES     = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const DAY_SHORT     = ['Su','Mo','Tu','We','Th','Fr','Sa'];

/* ── State ───────────────────────────────────────────────────── */
let state = {
  format:       '12',          // '12' | '24'
  alarms:       [],            // Array<Alarm>
  ringingId:    null,          // id of currently ringing alarm | null
  editingId:    null,          // id of alarm being edited | null
};

/**
 * Alarm shape:
 * {
 *   id:       string,
 *   time:     string,   // "HH:MM" (24-hour storage format)
 *   label:    string,
 *   days:     number[], // 0=Sun … 6=Sat; [] = one-time
 *   enabled:  boolean,
 * }
 */

/* ── Audio Engine ────────────────────────────────────────────── */
let audioCtx = null;
let alarmNodes = [];   // currently playing oscillator + gain nodes

/**
 * Synthesise an alarm beep pattern using the Web Audio API.
 * Plays a repeating two-tone chirp.
 */
function startAlarmSound() {
  stopAlarmSound();   // safety: ensure no duplicate

  audioCtx = new (window.AudioContext || window.webkitAudioContext)();

  /**
   * Schedule a two-tone chirp at `startTime` (seconds from audioCtx.currentTime).
   * Returns an array of nodes for cleanup.
   */
  function scheduleChirp(startTime) {
    const nodes = [];
    const tones = [880, 1100]; // A5, C#6

    tones.forEach((freq, i) => {
      const osc  = audioCtx.createOscillator();
      const gain = audioCtx.createGain();

      osc.type      = 'square';
      osc.frequency.setValueAtTime(freq, startTime + i * 0.18);

      // Quick attack → sustain → release
      gain.gain.setValueAtTime(0, startTime + i * 0.18);
      gain.gain.linearRampToValueAtTime(0.12, startTime + i * 0.18 + 0.02);
      gain.gain.setValueAtTime(0.12, startTime + i * 0.18 + 0.12);
      gain.gain.linearRampToValueAtTime(0, startTime + i * 0.18 + 0.16);

      osc.connect(gain);
      gain.connect(audioCtx.destination);

      const stopAt = startTime + i * 0.18 + 0.18;
      osc.start(startTime + i * 0.18);
      osc.stop(stopAt);

      nodes.push(osc, gain);
    });

    return nodes;
  }

  // Schedule chirps every second for as long as the alarm is active
  const INTERVAL = 0.9;  // seconds between chirps
  const COUNT    = 600;  // max chirps (10 min worth)

  for (let i = 0; i < COUNT; i++) {
    const t = audioCtx.currentTime + i * INTERVAL;
    alarmNodes.push(...scheduleChirp(t));
  }
}

function stopAlarmSound() {
  if (audioCtx) {
    // Stop all scheduled nodes immediately
    alarmNodes.forEach(node => {
      try { node.stop ? node.stop(0) : node.disconnect(); } catch (_) {}
    });
    alarmNodes = [];
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
}

/* ── Persistence ─────────────────────────────────────────────── */
function saveState() {
  try {
    // Only persist format + alarms (not transient ringing/editing state)
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      format: state.format,
      alarms: state.alarms,
    }));
  } catch (e) {
    console.warn('Could not save to localStorage:', e);
  }
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved.format) state.format = saved.format;
    if (Array.isArray(saved.alarms)) state.alarms = saved.alarms;
  } catch (e) {
    console.warn('Could not load state from localStorage:', e);
  }
}

/* ── Utility Helpers ─────────────────────────────────────────── */
function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

/**
 * Convert a 24-hour "HH:MM" time string to display format.
 * Returns { display, period }. period is '' for 24h mode.
 */
function formatTime(time24, fmt) {
  const [hStr, mStr] = time24.split(':');
  let h = parseInt(hStr, 10);
  const m = mStr;

  if (fmt === '24') {
    return { display: `${String(h).padStart(2,'0')}:${m}`, period: '' };
  }

  const period = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return { display: `${h}:${m}`, period };
}

/**
 * Returns a human-readable label for the repeat days array.
 */
function daysLabel(days) {
  if (!days || days.length === 0) return 'Once';
  const sorted = [...days].sort((a, b) => a - b);
  if (sorted.length === 7) return 'Every day';
  if (sorted.join(',') === '1,2,3,4,5') return 'Weekdays';
  if (sorted.join(',') === '0,6')       return 'Weekends';
  return sorted.map(d => DAY_SHORT[d]).join(' · ');
}

/**
 * Returns the number of milliseconds until the next occurrence of the given alarm.
 * Returns Infinity if the alarm is disabled or won't fire.
 */
function msUntilAlarm(alarm) {
  if (!alarm.enabled) return Infinity;

  const now  = new Date();
  const [ah, am] = alarm.time.split(':').map(Number);
  const nowDay  = now.getDay();
  const nowMins = now.getHours() * 60 + now.getMinutes();
  const almMins = ah * 60 + am;

  if (alarm.days.length === 0) {
    // One-time alarm
    const todayFuture = almMins > nowMins;
    return todayFuture
      ? (almMins - nowMins) * 60000 - now.getSeconds() * 1000
      : Infinity;  // already passed today (one-time, not repeating)
  }

  // Repeating: find the soonest future occurrence
  for (let offset = 0; offset < 8; offset++) {
    const day = (nowDay + offset) % 7;
    if (!alarm.days.includes(day)) continue;

    if (offset === 0 && almMins <= nowMins) continue; // passed today

    const minsUntil = offset * 1440 + (almMins - nowMins);
    return minsUntil * 60000 - (offset === 0 ? now.getSeconds() * 1000 : 0);
  }

  return Infinity;
}

/**
 * Format a duration in ms to a human-readable "in X h Y m" string.
 */
function formatCountdown(ms) {
  if (ms === Infinity || ms < 0) return null;
  const totalMins = Math.round(ms / 60000);
  if (totalMins < 1) return 'in less than a minute';
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  const parts = [];
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  return `in ${parts.join(' ')}`;
}

/* ── Clock Tick ──────────────────────────────────────────────── */
const clockDisplayEl = document.getElementById('clockDisplay');
const clockDateEl    = document.getElementById('clockDate');

/**
 * Master tick: updates clock display AND checks for ringing alarms.
 * Called every second via setInterval.
 */
function tick() {
  const now = new Date();

  // ── Update clock display ──
  const h   = String(now.getHours()).padStart(2, '0');
  const m   = String(now.getMinutes()).padStart(2, '0');
  const s   = String(now.getSeconds()).padStart(2, '0');

  let displayStr;
  if (state.format === '24') {
    displayStr = `${h}:${m}:${s}`;
  } else {
    let h12 = now.getHours() % 12 || 12;
    const period = now.getHours() >= 12 ? 'PM' : 'AM';
    displayStr = `${h12}:${m}:${s} ${period}`;
  }

  clockDisplayEl.textContent = displayStr;

  // Date string
  const dateStr = now.toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
  });
  clockDateEl.textContent = dateStr;

  // ── Check alarms ──
  if (state.ringingId === null) {
    const currentTimeStr = `${h}:${m}`;   // "HH:MM"
    const currentDay     = now.getDay();

    for (const alarm of state.alarms) {
      if (!alarm.enabled) continue;
      if (alarm.time !== currentTimeStr) continue;

      // Match day: either one-time (no days set) or day matches
      const dayMatch = alarm.days.length === 0 || alarm.days.includes(currentDay);
      if (!dayMatch) continue;

      // Only fire once — check that seconds are in the first 10s of the minute
      // to survive clock drift / tab wakeups
      if (now.getSeconds() < 10) {
        triggerAlarm(alarm.id);
        break;
      }
    }
  }

  // ── Update upcoming banner ──
  updateUpcomingBanner();
}

/* ── Alarm Trigger / Snooze / Stop ───────────────────────────── */
function triggerAlarm(id) {
  state.ringingId = id;
  startAlarmSound();

  // Show overlay
  const alarm = state.alarms.find(a => a.id === id);
  if (alarm) {
    document.getElementById('overlayLabel').textContent =
      alarm.label || `Alarm at ${formatTime(alarm.time, state.format).display}`;
  }

  document.getElementById('alarmOverlay').hidden = false;
  clockDisplayEl.classList.add('alarm-ringing');

  // Highlight card
  renderAlarmList();
}

function stopAlarm(autoDisableOneTime = true) {
  stopAlarmSound();

  if (autoDisableOneTime && state.ringingId) {
    const alarm = state.alarms.find(a => a.id === state.ringingId);
    // Disable one-time alarms after they fire
    if (alarm && alarm.days.length === 0) {
      alarm.enabled = false;
    }
  }

  state.ringingId = null;
  document.getElementById('alarmOverlay').hidden = true;
  clockDisplayEl.classList.remove('alarm-ringing');
  saveState();
  renderAlarmList();
}

function snoozeAlarm() {
  if (!state.ringingId) return;

  stopAlarmSound();

  // Create a one-time snooze alarm 5 minutes from now
  const snoozeTime = new Date(Date.now() + SNOOZE_MS);
  const sh = String(snoozeTime.getHours()).padStart(2, '0');
  const sm = String(snoozeTime.getMinutes()).padStart(2, '0');

  const snoozeAlarm = {
    id:      generateId(),
    time:    `${sh}:${sm}`,
    label:   'Snooze',
    days:    [],
    enabled: true,
  };

  // Disable original if one-time
  const original = state.alarms.find(a => a.id === state.ringingId);
  if (original && original.days.length === 0) {
    original.enabled = false;
  }

  state.alarms.push(snoozeAlarm);
  state.ringingId = null;
  document.getElementById('alarmOverlay').hidden = true;
  clockDisplayEl.classList.remove('alarm-ringing');
  saveState();
  renderAlarmList();
}

/* ── Upcoming Banner ─────────────────────────────────────────── */
function updateUpcomingBanner() {
  const banner = document.getElementById('upcomingBanner');
  const textEl = document.getElementById('upcomingText');

  // Find soonest alarm
  let soonest = null;
  let soonestMs = Infinity;

  for (const alarm of state.alarms) {
    const ms = msUntilAlarm(alarm);
    if (ms < soonestMs) {
      soonestMs = ms;
      soonest   = alarm;
    }
  }

  if (!soonest || soonestMs === Infinity) {
    banner.hidden = true;
    return;
  }

  const countdown = formatCountdown(soonestMs);
  if (!countdown) { banner.hidden = true; return; }

  const { display, period } = formatTime(soonest.time, state.format);
  const label = soonest.label ? ` · ${soonest.label}` : '';
  textEl.textContent = `Next alarm ${countdown} — ${display}${period ? ' ' + period : ''}${label}`;
  banner.hidden = false;
}

/* ── Form Handling ───────────────────────────────────────────── */
const formError    = document.getElementById('formError');
const btnAddAlarm  = document.getElementById('btnAddAlarm');
const btnCancel    = document.getElementById('btnCancelEdit');
const alarmTimeIn  = document.getElementById('alarmTime');
const alarmLabelIn = document.getElementById('alarmLabel');

// Collect currently selected days from the day-selector buttons
function getSelectedDays() {
  return [...document.querySelectorAll('.day-btn[aria-pressed="true"]')]
    .map(btn => parseInt(btn.dataset.day, 10));
}

// Set day-selector button states
function setSelectedDays(days) {
  document.querySelectorAll('.day-btn').forEach(btn => {
    const d = parseInt(btn.dataset.day, 10);
    const on = days.includes(d);
    btn.classList.toggle('selected', on);
    btn.setAttribute('aria-pressed', String(on));
  });
}

// Day button toggle
document.querySelectorAll('.day-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const pressed = btn.getAttribute('aria-pressed') === 'true';
    btn.setAttribute('aria-pressed', String(!pressed));
    btn.classList.toggle('selected', !pressed);
  });
});

// Validate and either add or update alarm
btnAddAlarm.addEventListener('click', () => {
  const timeVal  = alarmTimeIn.value.trim();
  const labelVal = alarmLabelIn.value.trim();
  const days     = getSelectedDays();

  // ── Validation ──
  if (!timeVal) {
    showError('Please select a time for the alarm.');
    alarmTimeIn.focus();
    return;
  }

  // Check for duplicate time+days combo (only when adding new)
  if (!state.editingId) {
    const duplicate = state.alarms.some(a =>
      a.time === timeVal &&
      JSON.stringify([...a.days].sort()) === JSON.stringify([...days].sort())
    );
    if (duplicate) {
      showError('An alarm with this time and repeat schedule already exists.');
      return;
    }
  }

  clearError();

  if (state.editingId) {
    // ── Edit mode ──
    const alarm = state.alarms.find(a => a.id === state.editingId);
    if (alarm) {
      alarm.time    = timeVal;
      alarm.label   = labelVal;
      alarm.days    = days;
      alarm.enabled = true;
    }
    state.editingId = null;
    btnAddAlarm.textContent = 'Add Alarm';
    btnCancel.hidden = true;
  } else {
    // ── Add mode ──
    state.alarms.push({
      id:      generateId(),
      time:    timeVal,
      label:   labelVal,
      days:    days,
      enabled: true,
    });
  }

  // Reset form
  alarmTimeIn.value  = '';
  alarmLabelIn.value = '';
  setSelectedDays([]);

  saveState();
  renderAlarmList();
});

// Cancel edit
btnCancel.addEventListener('click', () => {
  state.editingId = null;
  alarmTimeIn.value  = '';
  alarmLabelIn.value = '';
  setSelectedDays([]);
  clearError();
  btnAddAlarm.textContent = 'Add Alarm';
  btnCancel.hidden = true;
});

function showError(msg) {
  formError.textContent = msg;
  formError.hidden = false;
}

function clearError() {
  formError.textContent = '';
  formError.hidden = true;
}

/* ── Format Toggle ───────────────────────────────────────────── */
document.querySelectorAll('.fmt-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.format = btn.dataset.fmt;
    document.querySelectorAll('.fmt-btn').forEach(b => {
      const active = b.dataset.fmt === state.format;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });
    saveState();
    renderAlarmList();
    updateUpcomingBanner();
  });
});

// Initialise format toggle state on load
function initFormatToggle() {
  document.querySelectorAll('.fmt-btn').forEach(b => {
    const active = b.dataset.fmt === state.format;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
}

/* ── Alarm List Rendering ────────────────────────────────────── */
const alarmListEl     = document.getElementById('alarmList');
const emptyStateEl    = document.getElementById('emptyState');
const alarmCountBadge = document.getElementById('alarmCountBadge');

function renderAlarmList() {
  // Sort alarms by time (24h)
  const sorted = [...state.alarms].sort((a, b) => a.time.localeCompare(b.time));

  alarmCountBadge.textContent = state.alarms.length;

  if (sorted.length === 0) {
    alarmListEl.innerHTML = '';
    emptyStateEl.hidden   = false;
    return;
  }

  emptyStateEl.hidden = true;

  alarmListEl.innerHTML = sorted.map(alarm => buildAlarmCardHTML(alarm)).join('');

  // Attach event listeners to freshly rendered cards
  attachAlarmCardListeners();
}

function buildAlarmCardHTML(alarm) {
  const { display, period } = formatTime(alarm.time, state.format);
  const days  = daysLabel(alarm.days);
  const label = alarm.label || 'Alarm';
  const isEnabled  = alarm.enabled;
  const isRinging  = alarm.id === state.ringingId;

  const classes = [
    'alarm-card',
    isEnabled  ? 'is-active'   : 'is-disabled',
    isRinging  ? 'is-ringing'  : '',
  ].filter(Boolean).join(' ');

  return `
    <div class="${classes}" role="listitem" data-id="${alarm.id}">
      <div class="alarm-time-block">
        <span class="alarm-time">${display}</span>
        ${period ? `<span class="alarm-period">${period}</span>` : ''}
      </div>

      <div class="alarm-info">
        <span class="alarm-label-text">${escapeHTML(label)}</span>
        <span class="alarm-days">${days}</span>
      </div>

      <div class="alarm-controls">
        <!-- Toggle -->
        <label class="toggle-switch" title="${isEnabled ? 'Disable' : 'Enable'} alarm">
          <input type="checkbox"
                 class="alarm-toggle"
                 data-id="${alarm.id}"
                 ${isEnabled ? 'checked' : ''}
                 aria-label="${isEnabled ? 'Disable' : 'Enable'} alarm: ${label}" />
          <span class="toggle-track"></span>
        </label>

        <!-- Edit -->
        <button class="icon-btn edit alarm-edit"
                data-id="${alarm.id}"
                title="Edit alarm"
                aria-label="Edit alarm: ${label}">✏️</button>

        <!-- Delete -->
        <button class="icon-btn delete alarm-delete"
                data-id="${alarm.id}"
                title="Delete alarm"
                aria-label="Delete alarm: ${label}">🗑️</button>
      </div>
    </div>
  `;
}

function attachAlarmCardListeners() {
  // Toggle enabled/disabled
  document.querySelectorAll('.alarm-toggle').forEach(toggle => {
    toggle.addEventListener('change', e => {
      const id = e.target.dataset.id;
      const alarm = state.alarms.find(a => a.id === id);
      if (alarm) {
        alarm.enabled = e.target.checked;
        saveState();
        renderAlarmList();
        updateUpcomingBanner();
      }
    });
  });

  // Edit
  document.querySelectorAll('.alarm-edit').forEach(btn => {
    btn.addEventListener('click', e => {
      const id = e.currentTarget.dataset.id;
      const alarm = state.alarms.find(a => a.id === id);
      if (!alarm) return;

      state.editingId = id;

      // Populate form
      alarmTimeIn.value  = alarm.time;
      alarmLabelIn.value = alarm.label;
      setSelectedDays(alarm.days);

      btnAddAlarm.textContent = 'Save Changes';
      btnCancel.hidden = false;

      clearError();

      // Scroll form into view
      document.querySelector('.add-alarm-section').scrollIntoView({
        behavior: 'smooth', block: 'start'
      });
      alarmTimeIn.focus();
    });
  });

  // Delete
  document.querySelectorAll('.alarm-delete').forEach(btn => {
    btn.addEventListener('click', e => {
      const id = e.currentTarget.dataset.id;

      // Stop alarm if this one is ringing
      if (state.ringingId === id) stopAlarm(false);

      state.alarms = state.alarms.filter(a => a.id !== id);

      // Clear edit mode if we're editing this alarm
      if (state.editingId === id) {
        state.editingId = null;
        alarmTimeIn.value  = '';
        alarmLabelIn.value = '';
        setSelectedDays([]);
        btnAddAlarm.textContent = 'Add Alarm';
        btnCancel.hidden = true;
        clearError();
      }

      saveState();
      renderAlarmList();
      updateUpcomingBanner();
    });
  });
}

/* ── Overlay Button Listeners ────────────────────────────────── */
document.getElementById('btnSnooze').addEventListener('click', snoozeAlarm);
document.getElementById('btnStop').addEventListener('click', () => stopAlarm(true));

// Also allow pressing Escape to stop alarm
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && state.ringingId !== null) stopAlarm(true);
});

/* ── Security: HTML escaping ─────────────────────────────────── */
function escapeHTML(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ── Initialise ──────────────────────────────────────────────── */
function init() {
  loadState();
  initFormatToggle();
  renderAlarmList();
  tick();  // immediate first tick so clock shows instantly
  setInterval(tick, 1000);
}

// Kick off once DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
