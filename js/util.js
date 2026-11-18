'use strict';
// Shared namespace and helpers. Classic scripts (no ES modules) so the app runs from file:// offline.
(function () {
  const TCV = (window.TCV = window.TCV || {});

  TCV.CAMERAS = [{ id: 'front' }, { id: 'back' }, { id: 'left_repeater' }, { id: 'right_repeater' }, { id: 'left_pillar' }, { id: 'right_pillar' }];
  TCV.CAMERA_IDS = TCV.CAMERAS.map((c) => c.id);
  // Resolved at call time so labels follow the current UI language.
  TCV.cameraLabel = (id) => TCV.t(`cam.${id}`);

  const SETTINGS_KEY = 'tslacam.settings.v1';

  function pad(value, width = 2) {
    return String(value).padStart(width, '0');
  }

  function formatDate(date) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function formatTime(date) {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function formatDuration(seconds) {
    const total = Math.max(0, Math.floor(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function formatBytes(bytes) {
    if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
    if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
    return `${Math.round(bytes / 1e3)} KB`;
  }

  // Largest index i with sorted[i] <= value, or -1.
  function floorIndex(sorted, value) {
    let lo = 0;
    let hi = sorted.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] <= value) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  }

  function loadSettings() {
    try {
      return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {};
    } catch (err) {
      return {};
    }
  }

  function saveSettings(settings) {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (err) {
      // Storage may be unavailable for file:// in some profiles; settings just won't persist.
    }
  }

  TCV.util = {
    pad,
    formatDate,
    formatTime,
    formatDateTime: (date) => `${formatDate(date)} ${formatTime(date)}`,
    formatDuration,
    formatBytes,
    floorIndex,
    clamp: (value, lo, hi) => Math.min(hi, Math.max(lo, value)),
    even: (value) => Math.max(2, Math.round(value / 2) * 2),
    addSeconds: (date, seconds) => new Date(date.getTime() + seconds * 1000),
    loadSettings,
    saveSettings,
  };
})();
