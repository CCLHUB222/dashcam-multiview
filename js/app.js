'use strict';
// UI wiring: import, session selection, preview loop, settings, export dialog.
(function () {
  const TCV = window.TCV;
  const U = TCV.util;
  const $ = (id) => document.getElementById(id);

  const DEFAULT_SETTINGS = {
    mainCam: 'front',
    layoutId: 'grid',
    unit: 'kmh',
    showTime: true,
    showHud: true,
    showMap: true,
    showLabels: true,
    // Online basemap is opt-in: it sends the approximate location to the tile server.
    showOnlineMap: false,
    rate: 1,
    overlayScale: 1.3,
    uiScale: 1.15,
    // Cameras switched off by the user; stored as an exclusion list so new cameras show by default.
    hiddenCams: [],
    // null follows the browser language until the user picks one.
    language: null,
    // Per layout: { panels: {id: {x, y, scale}}, cams: {cam: {x, y, w, h}}, order: [cam] }, all fractions.
    arrangements: {},
  };
  const PANEL_SCALE_MIN = 0.5;
  const PANEL_SCALE_MAX = 2.5;
  const CELL_MIN_FRACTION = 0.08;
  const HANDLE_CSS_PX = 12;
  const DRAG_THRESHOLD_PX = 4;
  const SEEK_STEP_S = 5;
  const FRAME_STEP_S = 1 / 30;
  const PANEL_INTERVAL_MS = 100;
  // Short waits after a jump are normal; only show the hint when loading is noticeably slow.
  const WAITING_HINT_DELAY_MS = 500;
  const MAP_PREFETCH_TIMEOUT_MS = 20000;
  // qp: constant-quality level; estimateBpp: typical bits per pixel at that level, between parked
  // and moving footage (for size estimates); fallbackBpp: target when only bitrate mode is supported.
  const QUALITY_PRESETS = {
    high: { qp: 22, estimateBpp: 0.25, fallbackBpp: 0.2 },
    standard: { qp: 26, estimateBpp: 0.14, fallbackBpp: 0.12 },
    compact: { qp: 30, estimateBpp: 0.08, fallbackBpp: 0.07 },
  };
  const MAX_BITRATE = 80e6;
  const MIN_BITRATE = 2e6;
  const RESOLUTION_CAPS = [3840, 2560, 1920, 1280];

  const state = {
    settings: { ...DEFAULT_SETTINGS, ...U.loadSettings() },
    sessions: [],
    session: null,
    layout: null,
    inPoint: null,
    outPoint: null,
    telemetryToken: 0,
    telemetryProgress: null,
    lastPanelUpdate: 0,
    exportRange: 'all',
    exportAbort: null,
    downloadUrl: null,
    waitingSince: null,
  };

  if (!Array.isArray(state.settings.hiddenCams)) state.settings.hiddenCams = [];
  // Drop settings saved by removed options (export format, the former Esri basemap). The new basemap
  // uses its own key so an old "on" choice never turns network access back on by itself.
  for (const key of ['exportFormat', 'showBasemap', 'basemapStyle']) delete state.settings[key];
  // A saved layout may have been removed in a later version.
  if (!TCV.LAYOUTS.some((layout) => layout.id === state.settings.layoutId)) state.settings.layoutId = DEFAULT_SETTINGS.layoutId;

  TCV.i18n.setLanguage(state.settings.language);
  const t = TCV.t;

  const player = new TCV.Player($('videoLayer'));
  const timeline = new TCV.Timeline($('timeline'), { onSeek: (t) => player.seek(t) });
  const preview = $('preview');
  // Transparent so the video elements underneath show through the camera cells.
  const previewCtx = preview.getContext('2d');

  // ---------- Helpers ----------
  let toastTimer = null;
  function toast(message, ms = 3500) {
    const el = $('toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, ms);
  }

  function setLoading(text) {
    $('loading').hidden = !text;
    if (text) $('loadingText').textContent = text;
  }

  function saveSettings() {
    U.saveSettings(state.settings);
  }

  function renderOptions() {
    const s = state.settings;
    return {
      showLabels: s.showLabels,
      showTime: s.showTime,
      showHud: s.showHud,
      showMap: s.showMap,
      unit: s.unit,
      overlayScale: s.overlayScale,
      basemap: s.showMap && s.showOnlineMap,
      panels: (arrangement(false) || {}).panels,
    };
  }

  // Saved positions for the current layout; `create` makes an empty record when missing.
  function arrangement(create) {
    const all = state.settings.arrangements;
    const id = state.settings.layoutId;
    if (!all[id] && create) all[id] = { panels: {}, cams: {}, order: [] };
    return all[id] || null;
  }

  // ---------- Import ----------
  async function importEntries(entries) {
    if (!entries.length) return;
    setLoading(t('loading.readFiles'));
    try {
      const { sessions, ignored } = await TCV.sessions.build(entries);
      if (!sessions.length) {
        toast(t('toast.noClips'));
        return;
      }
      const known = new Set(state.sessions.map((s) => s.key));
      const added = sessions.filter((s) => !known.has(s.key));
      state.sessions = [...state.sessions, ...added].sort((a, b) => b.start - a.start);
      renderSessionList();
      const message = [t('toast.imported', { count: added.length })];
      if (ignored) message.push(t('toast.skipped', { count: ignored }));
      toast(message.join(t('list.separator')));
      if (added.length) await selectSession(added[0]);
    } catch (err) {
      console.error(err);
      toast(t('toast.importFailed', { message: err.message }));
    } finally {
      setLoading(null);
    }
  }

  function renderSessionList() {
    const list = $('sessionList');
    $('sessionCount').textContent = state.sessions.length ? String(state.sessions.length) : '';
    if (!state.sessions.length) {
      list.innerHTML = '<p class="empty-note"></p>';
      list.firstChild.textContent = t('sessions.empty');
      return;
    }
    list.innerHTML = '';
    for (const session of state.sessions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'session' + (session === state.session ? ' active' : '');
      const thumb = document.createElement('div');
      thumb.className = 'session-thumb';
      if (session.thumbUrl) thumb.style.backgroundImage = `url("${session.thumbUrl}")`;
      else thumb.innerHTML = '<svg viewBox="0 0 24 24"><rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-3v10l-5-3"/></svg>';
      const meta = document.createElement('div');
      meta.className = 'session-meta';
      const minutes = Math.max(1, Math.round(session.duration / 60));
      meta.innerHTML = `
        <div class="session-time">${U.formatDate(session.start)} ${U.formatTime(session.start).slice(0, 5)}</div>
        <div class="session-sub"><span class="badge${session.kind === 'sentry' ? ' badge-accent' : ''}">${t(`kind.${session.kind}`)}</span>${session.prepared ? U.formatDuration(session.duration) : t('session.minutes', { count: minutes })} · ${t('session.cameras', { count: session.cameras.length })}</div>`;
      if (session.eventReason) {
        const reasonKey = `reason.${session.eventReason}`;
        const reasonText = t(reasonKey) === reasonKey ? session.eventReason : t(reasonKey);
        const reason = document.createElement('div');
        reason.className = 'session-sub';
        reason.textContent = reasonText + (session.event && session.event.city ? ` · ${session.event.city}` : '');
        meta.appendChild(reason);
      }
      button.append(thumb, meta);
      button.addEventListener('click', () => selectSession(session));
      list.appendChild(button);
    }
  }

  async function selectSession(session) {
    if (session === state.session) return;
    player.pause();
    state.telemetryToken++;
    if (!session.prepared) {
      setLoading(t('loading.analyze'));
      try {
        await TCV.sessions.prepare(session);
      } catch (err) {
        console.error(err);
        toast(t('toast.cannotRead', { message: err.message }));
        setLoading(null);
        return;
      }
      setLoading(null);
      if (session.warnings.length) toast(t('toast.someUnreadable', { count: session.warnings.length }));
    }
    if (!session.segments.length) {
      toast(t('toast.noPlayable'));
      return;
    }
    state.session = session;
    state.inPoint = null;
    state.outPoint = null;
    player.load(session);
    timeline.setSession(session);
    timeline.setRange(null, null);
    if (!session.cameras.includes(state.settings.mainCam)) state.settings.mainCam = session.cameras[0];
    keepMainVisible();
    $('dropzone').hidden = true;
    $('previewStage').hidden = false;
    $('btnExport').disabled = !TCV.exporter.isSupported();
    renderSessionTitle();
    renderSessionList();
    renderCameraButtons();
    applyLayout();
    updateRangeText();
    loadTelemetry(session);
  }

  function renderSessionTitle() {
    const session = state.session;
    if (!session) return;
    const title = $('sessionTitle');
    title.innerHTML = '<b></b>';
    title.firstChild.textContent = U.formatDateTime(session.start);
    title.append(` ${session.folderName || t('session.root')} · ${U.formatDuration(session.duration)}`);
  }

  async function loadTelemetry(session) {
    const token = state.telemetryToken;
    if (session.telemetryLoaded) {
      state.telemetryProgress = null;
      return;
    }
    session.telemetry = null;
    // Kept as { key, vars } so the status re-renders in the right language after a switch.
    state.telemetryProgress = { key: 'telemetry.parsing' };
    try {
      await TCV.sessions.loadTelemetry(
        session,
        (done, total) => {
          if (token === state.telemetryToken) state.telemetryProgress = { key: 'telemetry.parsingProgress', vars: { done, total } };
        },
        () => token !== state.telemetryToken
      );
      if (token !== state.telemetryToken) return;
      session.telemetryLoaded = true;
      state.telemetryProgress = session.telemetry && session.telemetry.records.length ? null : { key: 'telemetry.none' };
    } catch (err) {
      console.error(err);
      if (token === state.telemetryToken) state.telemetryProgress = { key: 'telemetry.failed' };
    }
  }

  function telemetryStatusText() {
    const progress = state.telemetryProgress;
    return progress ? t(progress.key, progress.vars) : '';
  }

  // ---------- Camera & layout ----------
  // Cameras of the session the user has not switched off; never empty.
  function visibleCameras() {
    const cams = state.session.cameras.filter((cam) => !state.settings.hiddenCams.includes(cam));
    return cams.length ? cams : state.session.cameras.slice(0, 1);
  }

  function keepMainVisible() {
    const visible = visibleCameras();
    if (!visible.includes(state.settings.mainCam)) state.settings.mainCam = visible[0];
  }

  function renderCameraButtons() {
    const container = $('camButtons');
    container.innerHTML = '';
    const available = state.session ? state.session.cameras : [];
    TCV.CAMERAS.forEach((cam, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cam-btn' + (cam.id === state.settings.mainCam ? ' active' : '');
      const label = TCV.cameraLabel(cam.id);
      button.textContent = label;
      button.title = t('cam.title', { label, key: index + 1 });
      button.disabled = !available.includes(cam.id);
      button.addEventListener('click', () => setMainCamera(cam.id));
      container.appendChild(button);
    });
    renderVisibleCameraButtons();
  }

  function renderVisibleCameraButtons() {
    const container = $('visibleCamButtons');
    container.innerHTML = '';
    const visible = state.session ? visibleCameras() : [];
    for (const cam of TCV.CAMERAS) {
      const shown = visible.includes(cam.id);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cam-btn cam-toggle' + (shown ? ' on' : '');
      const label = TCV.cameraLabel(cam.id);
      button.textContent = label;
      button.title = t(shown ? 'cam.hide' : 'cam.show', { label });
      button.setAttribute('aria-pressed', String(shown));
      button.disabled = !state.session || !state.session.cameras.includes(cam.id);
      button.addEventListener('click', () => toggleCameraVisible(cam.id));
      container.appendChild(button);
    }
  }

  function toggleCameraVisible(cam) {
    if (!state.session) return;
    const hidden = state.settings.hiddenCams;
    if (hidden.includes(cam)) {
      state.settings.hiddenCams = hidden.filter((c) => c !== cam);
    } else {
      if (visibleCameras().length <= 1) {
        toast(t('toast.keepOne'));
        return;
      }
      state.settings.hiddenCams = [...hidden, cam];
      keepMainVisible();
    }
    saveSettings();
    renderCameraButtons();
    applyLayout();
  }

  function renderLayoutButtons() {
    const container = $('layoutButtons');
    container.innerHTML = '';
    for (const layout of TCV.LAYOUTS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'layout-btn' + (layout.id === state.settings.layoutId ? ' active' : '');
      button.innerHTML = `${TCV.layouts.iconSvg(layout)}<span>${t(`layout.${layout.id}`)}</span>`;
      button.addEventListener('click', () => {
        state.settings.layoutId = layout.id;
        saveSettings();
        renderLayoutButtons();
        applyLayout();
      });
      container.appendChild(button);
    }
  }

  function setMainCamera(cam) {
    if (!state.session || !state.session.cameras.includes(cam)) return;
    // Picking a switched-off camera as main turns it back on.
    state.settings.hiddenCams = state.settings.hiddenCams.filter((c) => c !== cam);
    state.settings.mainCam = cam;
    saveSettings();
    renderCameraButtons();
    applyLayout();
  }

  function applyLayout() {
    if (!state.session) return;
    rebuildLayout();
    player.setCameras(TCV.layouts.camerasOf(state.layout), state.settings.mainCam);
  }

  // Recomputes cell geometry only; used on every drag step, so it must not touch the player.
  function rebuildLayout() {
    const definition = TCV.layouts.get(state.settings.layoutId);
    state.layout = TCV.layouts.arrange(definition.build(state.settings.mainCam, visibleCameras()), arrangement(false));
  }

  function resetArrangement() {
    delete state.settings.arrangements[state.settings.layoutId];
    saveSettings();
    if (state.session) rebuildLayout();
  }

  // ---------- Settings controls ----------
  // Range input bound to a numeric setting, shown as a percentage next to it.
  function bindSlider(key, apply) {
    const input = $(key);
    const output = $(`${key}Value`);
    input.value = String(state.settings[key]);
    const sync = () => {
      output.textContent = `${Math.round(state.settings[key] * 100)}%`;
      apply();
    };
    input.addEventListener('input', () => {
      state.settings[key] = Number(input.value);
      sync();
    });
    input.addEventListener('change', saveSettings);
    sync();
  }

  function bindSettings() {
    document.querySelectorAll('[data-setting]').forEach((input) => {
      const key = input.dataset.setting;
      input.checked = !!state.settings[key];
      input.addEventListener('change', () => {
        state.settings[key] = input.checked;
        saveSettings();
      });
    });
    const unitButtons = document.querySelectorAll('#unitGroup button');
    const syncUnit = () => unitButtons.forEach((b) => b.classList.toggle('active', b.dataset.unit === state.settings.unit));
    unitButtons.forEach((b) =>
      b.addEventListener('click', () => {
        state.settings.unit = b.dataset.unit;
        saveSettings();
        syncUnit();
      })
    );
    syncUnit();

    const languageButtons = document.querySelectorAll('#languageGroup button');
    const syncLanguage = () => languageButtons.forEach((b) => b.classList.toggle('active', b.dataset.language === TCV.i18n.language));
    languageButtons.forEach((b) =>
      b.addEventListener('click', () => {
        state.settings.language = b.dataset.language;
        saveSettings();
        TCV.i18n.setLanguage(b.dataset.language);
        syncLanguage();
        refreshLanguage();
      })
    );
    syncLanguage();

    bindSlider('overlayScale', () => {});
    bindSlider('uiScale', () => {
      document.documentElement.style.setProperty('--ui-scale', String(state.settings.uiScale));
      TCV.uiScale = state.settings.uiScale;
    });
    $('btnResetArrangement').addEventListener('click', resetArrangement);

    $('btnGoogleMaps').addEventListener('click', () => {
      const record = state.session ? TCV.sessions.telemetryAt(state.session, player.time) : null;
      if (!record || (record.lat === 0 && record.lon === 0)) return;
      const query = `${record.lat.toFixed(6)},${record.lon.toFixed(6)}`;
      window.open(`https://www.google.com/maps/search/?api=1&query=${query}`, '_blank', 'noopener');
    });

    const rateButtons = document.querySelectorAll('#rateGroup button');
    const syncRate = () => rateButtons.forEach((b) => b.classList.toggle('active', Number(b.dataset.rate) === state.settings.rate));
    rateButtons.forEach((b) =>
      b.addEventListener('click', () => {
        state.settings.rate = Number(b.dataset.rate);
        player.setRate(state.settings.rate);
        saveSettings();
        syncRate();
      })
    );
    player.setRate(state.settings.rate);
    syncRate();
  }

  // ---------- Range ----------
  function setInPoint() {
    if (!state.session) return;
    state.inPoint = player.time;
    if (state.outPoint !== null && state.outPoint <= state.inPoint) state.outPoint = null;
    timeline.setRange(state.inPoint, state.outPoint);
    updateRangeText();
  }

  function setOutPoint() {
    if (!state.session) return;
    state.outPoint = player.time;
    if (state.inPoint !== null && state.inPoint >= state.outPoint) state.inPoint = null;
    timeline.setRange(state.inPoint, state.outPoint);
    updateRangeText();
  }

  function clearRange() {
    state.inPoint = null;
    state.outPoint = null;
    timeline.setRange(null, null);
    updateRangeText();
  }

  function selectionRange() {
    if (!state.session || (state.inPoint === null && state.outPoint === null)) return null;
    return [state.inPoint !== null ? state.inPoint : 0, state.outPoint !== null ? state.outPoint : state.session.duration];
  }

  function describeRange(range) {
    const session = state.session;
    const a = U.formatTime(TCV.sessions.realTimeAt(session, range[0]));
    const b = U.formatTime(TCV.sessions.realTimeAt(session, range[1]));
    return t('range.span', { start: a, end: b, duration: U.formatDuration(range[1] - range[0]) });
  }

  function updateRangeText() {
    const range = selectionRange();
    $('rangeText').textContent = range ? t('range.label', { range: describeRange(range) }) : '';
  }

  // ---------- Preview loop ----------
  function fitPreview() {
    const viewer = $('viewer');
    const availableW = viewer.clientWidth - 32;
    const availableH = viewer.clientHeight - 32;
    const aspect = state.layout.width / state.layout.height;
    let w = availableW;
    let h = w / aspect;
    if (h > availableH) {
      h = availableH;
      w = h * aspect;
    }
    w = Math.max(1, Math.floor(w));
    h = Math.max(1, Math.floor(h));
    const dpr = (window.devicePixelRatio || 1) * state.settings.uiScale;
    const pixelW = Math.min(Math.round(w * dpr), Math.round(state.layout.width));
    const pixelH = Math.round(pixelW / aspect);
    const stage = $('previewStage');
    if (stage.style.width !== `${w}px` || stage.style.height !== `${h}px`) {
      stage.style.width = `${w}px`;
      stage.style.height = `${h}px`;
    }
    state.previewCssWidth = w;
    if (preview.width !== pixelW || preview.height !== pixelH) {
      preview.width = pixelW;
      preview.height = pixelH;
    }
  }

  // Positions each camera's <video> over its cell so the browser composites it directly;
  // returns the cameras shown this way (the rest are drawn on the canvas from snapshots).
  function placeVideos() {
    const live = new Set();
    const shown = new Set();
    const scale = state.previewCssWidth / state.layout.width;
    state.layout.cells.forEach((cell, index) => {
      if (!cell.cam) return;
      const el = player.currentElement(cell.cam);
      const source = player.getSource(cell.cam);
      if (!el || !source || source.image !== el) return;
      live.add(cell.cam);
      shown.add(el);
      const box = `left:${(cell.x * scale).toFixed(2)}px;top:${(cell.y * scale).toFixed(2)}px;width:${(cell.w * scale).toFixed(2)}px;height:${(cell.h * scale).toFixed(2)}px;opacity:1;z-index:${index + 1}`;
      if (el.dataset.box !== box) {
        el.style.cssText = box;
        el.dataset.box = box;
      }
    });
    for (const el of $('videoLayer').children) {
      if (!shown.has(el) && el.dataset.box !== '') {
        el.style.cssText = '';
        el.dataset.box = '';
      }
    }
    return live;
  }

  function updateClock() {
    const session = state.session;
    const real = U.formatDateTime(TCV.sessions.realTimeAt(session, player.time));
    if ($('clockReal').textContent !== real) $('clockReal').textContent = real;
    const elapsed = `${U.formatDuration(player.time)} / ${U.formatDuration(session.duration)}`;
    if ($('clockElapsed').textContent !== elapsed) $('clockElapsed').textContent = elapsed;
    document.body.classList.toggle('is-playing', player.playing);
  }

  function row(label, value, cls = '') {
    return `<dt>${label}</dt><dd class="${cls}">${value}</dd>`;
  }

  function updateMapControls(record) {
    $('btnGoogleMaps').disabled = !record || (record.lat === 0 && record.lon === 0);
    const status = state.settings.showMap && state.settings.showOnlineMap ? TCV.basemap.status() : 'idle';
    const statusEl = $('mapStatus');
    statusEl.textContent = status === 'loading' ? t('basemap.loading') : status === 'error' ? t('basemap.offline') : '';
    statusEl.classList.toggle('error', status === 'error');
  }

  function updateTelemetryPanel(now) {
    if (now - state.lastPanelUpdate < PANEL_INTERVAL_MS) return;
    state.lastPanelUpdate = now;
    $('telemetryStatus').textContent = telemetryStatusText();
    const session = state.session;
    const record = session ? TCV.sessions.telemetryAt(session, player.time) : null;
    updateMapControls(record);
    const panel = $('telemetryPanel');
    if (!record) {
      const note = !session ? t('telemetry.notLoaded') : state.telemetryProgress ? t('telemetry.reading') : t('telemetry.noData');
      panel.innerHTML = `<dd class="telemetry-empty">${note}</dd>`;
      return;
    }
    const unit = state.settings.unit === 'mph' ? 'mph' : 'km/h';
    const blinker = [record.blinkerLeft ? t('blinker.left') : '', record.blinkerRight ? t('blinker.right') : ''].filter(Boolean).join(t('list.and')) || '—';
    const autopilot = TCV.overlay.AUTOPILOT[record.autopilot] || '—';
    const g = (v) => (v / 9.80665).toFixed(2);
    panel.innerHTML = [
      row(t('row.speed'), `${TCV.overlay.speedValue(record, state.settings.unit).toFixed(1)} ${unit}`),
      row(t('row.gear'), TCV.overlay.GEARS[record.gear] || '—'),
      row(t('row.accelerator'), `${Math.round(record.accelerator)}%`),
      row(t('row.brake'), record.brake ? t('brake.on') : '—', record.brake ? 'brake-on' : ''),
      row(t('row.steering'), `${record.steering.toFixed(1)}°`),
      row(t('row.blinker'), blinker, blinker !== '—' ? 'on' : ''),
      row(t('row.autopilot'), autopilot, autopilot !== '—' ? 'ap-on' : ''),
      row(t('row.heading'), `${Math.round(record.heading)}°`),
      row(t('row.lat'), record.lat.toFixed(6)),
      row(t('row.lon'), record.lon.toFixed(6)),
      row(t('row.accel'), `${g(record.accelX)} / ${g(record.accelY)} g`),
    ].join('');
  }

  function updateWaitingHint(now) {
    const waiting = !!state.session && player.waiting;
    if (!waiting) state.waitingSince = null;
    else if (state.waitingSince === null) state.waitingSince = now;
    const show = waiting && now - state.waitingSince > WAITING_HINT_DELAY_MS;
    const hint = $('bufferHint');
    if (hint.hidden === show) hint.hidden = !show;
  }

  function frame(now) {
    if (state.session && state.layout) {
      player.tick(now);
      fitPreview();
      const options = renderOptions();
      options.liveCams = placeVideos();
      const target = drag ? drag.hit : state.hover;
      if (target) {
        options.highlight = target;
        options.handleSize = HANDLE_CSS_PX * previewRatio();
      }
      state.panels = TCV.renderer.render(
        previewCtx, preview.width, preview.height, state.layout,
        (cam) => player.getSource(cam),
        options,
        TCV.sessions.frameInfo(state.session, player.time)
      );
      updateClock();
      timeline.draw(player.time);
    }
    updateWaitingHint(now);
    updateTelemetryPanel(now);
    requestAnimationFrame(frame);
  }

  // ---------- Preview drag & resize ----------
  // Canvas pixels per on-screen pixel.
  function previewRatio() {
    return preview.width / preview.getBoundingClientRect().width;
  }

  function canvasPoint(event) {
    const rect = preview.getBoundingClientRect();
    return { x: ((event.clientX - rect.left) / rect.width) * preview.width, y: ((event.clientY - rect.top) / rect.height) * preview.height };
  }

  function contains(rect, point) {
    return point.x >= rect.x && point.x <= rect.x + rect.w && point.y >= rect.y && point.y <= rect.y + rect.h;
  }

  function cellRect(cell) {
    const scale = preview.width / state.layout.width;
    return { x: cell.x * scale, y: cell.y * scale, w: cell.w * scale, h: cell.h * scale };
  }

  // Topmost draggable element under the point: overlay panels first, then movable cells.
  function hitTest(point) {
    const panels = (state.panels || []).map((p) => ({ kind: 'panel', id: p.id, rect: { x: p.x, y: p.y, w: p.w, h: p.h, k: p.k } }));
    const cells = state.layout.cells
      .filter((cell) => TCV.layouts.isMovable(state.layout, cell))
      .map((cell) => ({ kind: 'cell', id: cell.cam, rect: cellRect(cell) }));
    const handle = HANDLE_CSS_PX * 1.5 * previewRatio();
    for (const target of [...panels.reverse(), ...cells.reverse()]) {
      if (!contains(target.rect, point)) continue;
      const r = target.rect;
      const onHandle = point.x >= r.x + r.w - handle && point.y >= r.y + r.h - handle;
      return { ...target, mode: onHandle ? 'resize' : 'move' };
    }
    return null;
  }

  function cursorFor(hit) {
    if (!hit) return '';
    return hit.mode === 'resize' ? 'nwse-resize' : 'move';
  }

  function dragPanel(hit, dx, dy) {
    const W = preview.width;
    const H = preview.height;
    const r = hit.rect;
    const base = TCV.overlay.baseScale(W, H, renderOptions());
    const startScale = r.k / base;
    const panels = arrangement(true).panels;
    if (hit.mode === 'move') {
      panels[hit.id] = { x: U.clamp(r.x + dx, 0, W - r.w) / W, y: U.clamp(r.y + dy, 0, H - r.h) / H, scale: startScale };
    } else {
      const factor = Math.max((r.w + dx) / r.w, (r.h + dy) / r.h);
      panels[hit.id] = { x: r.x / W, y: r.y / H, scale: U.clamp(startScale * factor, PANEL_SCALE_MIN, PANEL_SCALE_MAX) };
    }
  }

  function dragCell(hit, dx, dy) {
    const W = preview.width;
    const H = preview.height;
    const r = hit.rect;
    let { x, y, w, h } = r;
    if (hit.mode === 'move') {
      x = U.clamp(r.x + dx, 0, W - r.w);
      y = U.clamp(r.y + dy, 0, H - r.h);
    } else {
      const aspect = r.w / r.h;
      const factor = Math.max((r.w + dx) / r.w, (r.h + dy) / r.h);
      w = U.clamp(r.w * factor, W * CELL_MIN_FRACTION, Math.min(W - r.x, (H - r.y) * aspect));
      h = w / aspect;
    }
    arrangement(true).cams[hit.id] = { x: x / W, y: y / H, w: w / W, h: h / H };
    rebuildLayout();
  }

  // Clicking without dragging keeps the old behaviour: promote a camera, otherwise play/pause.
  let drag = null;

  preview.addEventListener('pointerdown', (event) => {
    if (!state.layout || event.button !== 0) return;
    const point = canvasPoint(event);
    drag = { hit: hitTest(point), start: point, clientX: event.clientX, clientY: event.clientY, moved: false };
    preview.setPointerCapture(event.pointerId);
  });

  preview.addEventListener('pointermove', (event) => {
    if (!state.layout) return;
    const point = canvasPoint(event);
    if (!drag) {
      state.hover = hitTest(point);
      preview.style.cursor = cursorFor(state.hover);
      return;
    }
    if (!drag.hit) return;
    if (!drag.moved) {
      if (Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY) < DRAG_THRESHOLD_PX) return;
      drag.moved = true;
      if (drag.hit.kind === 'cell') {
        // The dragged camera is drawn on top from now on.
        const record = arrangement(true);
        record.order = [...record.order.filter((cam) => cam !== drag.hit.id), drag.hit.id];
      }
    }
    const dx = point.x - drag.start.x;
    const dy = point.y - drag.start.y;
    if (drag.hit.kind === 'panel') dragPanel(drag.hit, dx, dy);
    else dragCell(drag.hit, dx, dy);
  });

  preview.addEventListener('pointerup', (event) => {
    if (!drag) return;
    const finished = drag;
    drag = null;
    if (finished.moved) saveSettings();
    // The main camera changes only from the sidebar, so a slightly-off drag never swaps it.
    else player.toggle();
  });

  preview.addEventListener('pointercancel', () => {
    drag = null;
  });

  preview.addEventListener('pointerleave', () => {
    if (!drag) state.hover = null;
  });

  // ---------- Export ----------
  function exportDimensions(cap) {
    const scale = Math.min(1, cap / Math.max(state.layout.width, state.layout.height));
    return [U.even(state.layout.width * scale), U.even(state.layout.height * scale)];
  }

  function currentExportRange() {
    const selection = selectionRange();
    return state.exportRange === 'selection' && selection ? selection : [0, state.session.duration];
  }

  function exportQuality() {
    return QUALITY_PRESETS[$('exportQuality').value] || QUALITY_PRESETS.standard;
  }

  // Only used when the encoder cannot do constant-quality encoding.
  function exportBitrate(width, height, fps) {
    return U.clamp(width * height * fps * exportQuality().fallbackBpp, MIN_BITRATE, MAX_BITRATE);
  }

  function updateExportSummary() {
    const range = currentExportRange();
    document.querySelectorAll('#exportRange button').forEach((b) => b.classList.toggle('active', b.dataset.range === state.exportRange));
    $('exportRangeText').textContent = describeRange(range);
    const [w, h] = $('exportResolution').value.split('x').map(Number);
    const fps = Number($('exportFps').value);
    const size = (w * h * fps * exportQuality().estimateBpp / 8) * (range[1] - range[0]);
    $('exportSummary').textContent = t('export.summary', {
      layout: t(`layout.${state.settings.layoutId}`),
      cam: TCV.cameraLabel(state.settings.mainCam),
      size: U.formatBytes(size),
    });
  }

  function openExportDialog() {
    if (!state.session || !state.layout) return;
    player.pause();
    const select = $('exportResolution');
    select.innerHTML = '';
    const natural = Math.max(state.layout.width, state.layout.height);
    const caps = [natural, ...RESOLUTION_CAPS.filter((c) => c < natural)];
    const preferred = caps.find((c) => c <= 1920) || caps[caps.length - 1];
    for (const cap of caps) {
      const [w, h] = exportDimensions(cap);
      const option = document.createElement('option');
      option.value = `${w}x${h}`;
      option.textContent = `${w} × ${h}${cap === natural ? t('export.native') : ''}`;
      option.selected = cap === preferred;
      select.appendChild(option);
    }
    state.exportRange = selectionRange() ? 'selection' : 'all';
    document.querySelector('#exportRange [data-range="selection"]').disabled = !selectionRange();
    showExportStage('settings');
    updateExportSummary();
    $('exportDialog').showModal();
  }

  function showExportStage(stage, message, kind) {
    $('exportSettings').hidden = stage !== 'settings';
    $('exportProgress').hidden = stage !== 'progress';
    $('btnExportStart').hidden = stage !== 'settings';
    $('btnExportDownload').hidden = !(stage === 'done' && state.downloadUrl);
    state.exportStage = stage;
    $('btnExportCancel').textContent = t(stage === 'progress' ? 'btn.cancelExport' : stage === 'done' ? 'btn.close' : 'btn.cancel');
    $('btnDialogClose').disabled = stage === 'progress';
    const messageEl = $('exportMessage');
    messageEl.hidden = !message;
    messageEl.textContent = message || '';
    messageEl.className = `dialog-message ${kind || ''}`;
  }

  async function openSink(filename) {
    if (window.showSaveFilePicker) {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [{ description: t('export.fileType'), accept: { 'video/mp4': ['.mp4'] } }],
        });
        return { sink: new TCV.FileSink(await handle.createWritable()), name: handle.name };
      } catch (err) {
        if (err.name === 'AbortError') return null;
        console.warn('showSaveFilePicker unavailable, falling back to download', err);
      }
    }
    return { sink: new TCV.MemorySink(), name: filename };
  }

  async function startExport() {
    const session = state.session;
    const range = currentExportRange();
    const [width, height] = $('exportResolution').value.split('x').map(Number);
    const fps = Number($('exportFps').value);
    const bitrate = exportBitrate(width, height, fps);
    const startName = U.formatDateTime(TCV.sessions.realTimeAt(session, range[0])).replace(/[: ]/g, (c) => (c === ' ' ? '_' : '-'));
    const filename = `TeslaCam_${startName}_${state.settings.layoutId}.mp4`;

    // The save picker needs the click's user activation, so it must run before any other await.
    const target = await openSink(filename);
    if (!target) return;
    const encoder = await TCV.exporter.pickEncoderConfig(width, height, fps, bitrate, exportQuality().qp);
    if (!encoder) {
      await target.sink.abort();
      showExportStage('settings', t('export.unsupported', { width, height }), 'error');
      return;
    }

    if (state.downloadUrl) URL.revokeObjectURL(state.downloadUrl);
    state.downloadUrl = null;
    const controller = new AbortController();
    state.exportAbort = controller;
    showExportStage('progress');
    $('progressBar').style.width = '0%';
    $('progressText').textContent = t('export.preparing');
    $('progressEta').textContent = '';
    const options = renderOptions();
    try {
      if (options.basemap && session.telemetry && session.telemetry.track.length > 1) {
        $('progressText').textContent = t('basemap.downloading');
        const result = await TCV.basemap.prefetch(TCV.overlay.trackView(session.telemetry.track), MAP_PREFETCH_TIMEOUT_MS);
        // Without tiles the overlay still draws the plain track, so the export goes on.
        if (result.failed) toast(t('basemap.someFailed', { count: result.failed }));
      }
      const blob = await TCV.exporter.run({
        session,
        layout: state.layout,
        width,
        height,
        fps,
        encoderConfig: encoder.config,
        quantizer: encoder.quantizer,
        range,
        renderOptions: options,
        sink: target.sink,
        signal: controller.signal,
        onProgress: (done, total, elapsedMs) => {
          $('progressBar').style.width = `${((done / total) * 100).toFixed(1)}%`;
          const speed = done / (elapsedMs / 1000);
          $('progressText').textContent = t('export.progress', { done, total, fps: speed.toFixed(1) });
          $('progressEta').textContent = t('export.eta', { time: U.formatDuration((total - done) / Math.max(speed, 0.01)) });
        },
      });
      if (blob) {
        state.downloadUrl = URL.createObjectURL(blob);
        const link = $('btnExportDownload');
        link.href = state.downloadUrl;
        link.download = filename;
        link.click();
        showExportStage('done', t('export.doneDownload', { size: U.formatBytes(blob.size), name: filename }), 'success');
      } else {
        showExportStage('done', t('export.doneSaved', { name: target.name }), 'success');
      }
    } catch (err) {
      if (err.name === 'AbortError') {
        showExportStage('settings', t('export.cancelled'));
      } else {
        console.error(err);
        showExportStage('settings', t('export.failed', { message: err.message }), 'error');
      }
    } finally {
      state.exportAbort = null;
    }
  }

  function bindExportDialog() {
    $('btnExport').addEventListener('click', openExportDialog);
    $('btnExportStart').addEventListener('click', startExport);
    $('btnExportCancel').addEventListener('click', () => {
      if (state.exportAbort) state.exportAbort.abort();
      else $('exportDialog').close();
    });
    $('exportDialog').addEventListener('cancel', (event) => {
      if (state.exportAbort) event.preventDefault();
    });
    document.querySelectorAll('#exportRange button').forEach((b) =>
      b.addEventListener('click', () => {
        state.exportRange = b.dataset.range;
        updateExportSummary();
      })
    );
    ['exportResolution', 'exportFps', 'exportQuality'].forEach((id) => $(id).addEventListener('change', updateExportSummary));
  }

  // ---------- Input bindings ----------
  function bindImport() {
    const openFolder = () => $('inputFolder').click();
    const openFiles = () => $('inputFiles').click();
    $('btnImportFolder').addEventListener('click', openFolder);
    $('btnEmptyFolder').addEventListener('click', openFolder);
    $('btnImportFiles').addEventListener('click', openFiles);
    $('btnEmptyFiles').addEventListener('click', openFiles);
    for (const id of ['inputFolder', 'inputFiles']) {
      $(id).addEventListener('change', async (event) => {
        const entries = TCV.sessions.collectFromFileList(event.target.files);
        event.target.value = '';
        await importEntries(entries);
      });
    }

    // Importing is button-only; a dropped file would otherwise make the browser open it and leave the app.
    for (const type of ['dragover', 'drop']) {
      window.addEventListener(type, (event) => {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
      });
    }
  }

  function bindTransport() {
    $('btnPlay').addEventListener('click', () => player.toggle());
    $('btnBack').addEventListener('click', () => player.seek(player.time - SEEK_STEP_S));
    $('btnForward').addEventListener('click', () => player.seek(player.time + SEEK_STEP_S));
    $('btnIn').addEventListener('click', setInPoint);
    $('btnOut').addEventListener('click', setOutPoint);
    $('btnClearRange').addEventListener('click', clearRange);

    document.addEventListener('keydown', (event) => {
      if ($('exportDialog').open || event.target.matches('input, select, textarea')) return;
      if (!state.session) return;
      const key = event.key;
      if (key === ' ') {
        event.preventDefault();
        player.toggle();
      } else if (key === 'ArrowLeft') {
        player.seek(player.time - (event.shiftKey ? 1 : SEEK_STEP_S));
      } else if (key === 'ArrowRight') {
        player.seek(player.time + (event.shiftKey ? 1 : SEEK_STEP_S));
      } else if (key === ',') {
        player.pause();
        player.seek(player.time - FRAME_STEP_S);
      } else if (key === '.') {
        player.pause();
        player.seek(player.time + FRAME_STEP_S);
      } else if (key === 'i' || key === 'I') {
        setInPoint();
      } else if (key === 'o' || key === 'O') {
        setOutPoint();
      } else if (key >= '1' && key <= '6') {
        setMainCamera(TCV.CAMERA_IDS[Number(key) - 1]);
      } else {
        return;
      }
    });
  }

  // Re-renders everything built from translated strings after a language switch.
  function refreshLanguage() {
    renderSessionList();
    renderSessionTitle();
    renderCameraButtons();
    renderLayoutButtons();
    updateRangeText();
    state.lastPanelUpdate = 0;
    updateTelemetryPanel(performance.now());
    if (!TCV.exporter.isSupported()) $('btnExport').title = t('export.noWebCodecs');
    if ($('exportDialog').open && state.exportStage === 'settings') {
      showExportStage('settings');
      updateExportSummary();
    }
  }

  // ---------- Boot ----------
  bindSettings();
  bindImport();
  bindTransport();
  bindExportDialog();
  renderCameraButtons();
  renderLayoutButtons();
  updateTelemetryPanel(performance.now());
  if (!TCV.exporter.isSupported()) {
    $('btnExport').title = t('export.noWebCodecs');
  }
  requestAnimationFrame(frame);

  // Exposed for debugging from the console.
  TCV.app = { state, player, importEntries };
})();
