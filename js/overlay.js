'use strict';
// Canvas overlays: recording time, driving HUD and GPS track. Shared by preview and export.
(function () {
  const TCV = window.TCV;
  const U = TCV.util;

  const FONT = '"Segoe UI", "Microsoft JhengHei", "PingFang TC", system-ui, sans-serif';
  // Dark card style modelled on the in-car centre display.
  const PANEL_BG = 'rgba(18, 18, 20, 0.78)';
  const PANEL_LINE = 'rgba(255, 255, 255, 0.08)';
  const TEXT = '#ffffff';
  const SUB = 'rgba(255, 255, 255, 0.55)';
  const MUTED = 'rgba(255, 255, 255, 0.45)';
  const DIM = 'rgba(255, 255, 255, 0.22)';
  const TRACK = 'rgba(255, 255, 255, 0.14)';
  const ACCENT = '#4f7bff';
  const GREEN = '#2fb35a';
  const RED = '#e82127';
  const GEARS = ['P', 'D', 'R', 'N']; // proto enum order
  const GEAR_ROW = ['P', 'R', 'N', 'D'];
  const AUTOPILOT = ['', 'FSD', 'Autosteer', 'TACC'];
  const BLINK_PERIOD_MS = 700;
  const HUD_W = 440;
  const HUD_H = 100;
  // Both cards share one height so they read as a matching set.
  const TIME_H = HUD_H;
  // GPS panel size and the span the track is fitted to, in 1920-wide reference units.
  const MAP_PANEL = 220;
  const MAP_FIT = 180;
  // Zoom limits matching web-map levels 2 and 17, so tiny or huge tracks stay readable.
  const MAP_MIN_SCALE = 4;
  const MAP_MAX_SCALE = 131072;

  function panel(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fillStyle = PANEL_BG;
    ctx.fill();
    ctx.lineWidth = Math.max(1, r / 14);
    ctx.strokeStyle = PANEL_LINE;
    ctx.stroke();
  }

  function speedValue(record, unit) {
    const kmh = Math.abs(record.speed) * 3.6;
    return unit === 'mph' ? kmh / 1.609344 : kmh;
  }

  function hasFix(record) {
    return record && (record.lat !== 0 || record.lon !== 0);
  }

  function dateLabel(date) {
    return `${U.formatDate(date).replace(/-/g, '/')} ${TCV.t('date.weekdays')[date.getDay()]}`;
  }

  // Size of the time panel in reference units (s = 1); fixed-width samples keep it from jittering.
  function measureTime(ctx, info) {
    const gps = hasFix(info.telemetry);
    ctx.font = `500 38px ${FONT}`;
    const timeWidth = ctx.measureText('00:00:00').width;
    ctx.font = `400 14px ${FONT}`;
    // Widest weekday of the current language, so the panel width never jitters day to day.
    const dateWidth = Math.max(...TCV.t('date.weekdays').map((day) => ctx.measureText(`0000/00/00 ${day}`).width));
    ctx.font = `400 12px ${FONT}`;
    const coordsWidth = gps ? ctx.measureText('-000.00000').width + 24 : 0;
    return { w: 18 + Math.max(timeWidth, dateWidth) + coordsWidth + 16, h: TIME_H, gps };
  }

  function drawTime(ctx, s, x, y, info) {
    const { w, gps } = measureTime(ctx, info);
    panel(ctx, x, y, w * s, TIME_H * s, 14 * s);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = TEXT;
    ctx.font = `500 ${38 * s}px ${FONT}`;
    ctx.fillText(U.formatTime(info.realTime), x + 18 * s, y + 52 * s);
    ctx.fillStyle = SUB;
    ctx.font = `400 ${14 * s}px ${FONT}`;
    ctx.fillText(dateLabel(info.realTime), x + 18 * s, y + 78 * s);
    if (gps) {
      const record = info.telemetry;
      ctx.textAlign = 'right';
      ctx.font = `400 ${12 * s}px ${FONT}`;
      ctx.fillText(record.lat.toFixed(5), x + (w - 16) * s, y + 46 * s);
      ctx.fillText(record.lon.toFixed(5), x + (w - 16) * s, y + 66 * s);
    }
  }

  function arrow(ctx, cx, cy, size, direction, color) {
    ctx.beginPath();
    ctx.moveTo(cx + direction * size, cy);
    ctx.lineTo(cx - direction * size * 0.1, cy - size * 0.8);
    ctx.lineTo(cx - direction * size * 0.1, cy - size * 0.3);
    ctx.lineTo(cx - direction * size, cy - size * 0.3);
    ctx.lineTo(cx - direction * size, cy + size * 0.3);
    ctx.lineTo(cx - direction * size * 0.1, cy + size * 0.3);
    ctx.lineTo(cx - direction * size * 0.1, cy + size * 0.8);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }

  // Steering wheel icon rotated by the wheel angle; green while driver assistance is engaged.
  function drawWheel(ctx, cx, cy, r, angleDeg, engaged, s) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((angleDeg * Math.PI) / 180);
    ctx.strokeStyle = engaged ? GREEN : SUB;
    ctx.lineWidth = (engaged ? 2.6 : 2.2) * s;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-r, 0);
    ctx.quadraticCurveTo(0, r * 0.35, r, 0);
    ctx.moveTo(0, r * 0.18);
    ctx.lineTo(0, r);
    ctx.stroke();
    ctx.restore();
  }

  function fillBar(ctx, x, y, w, h, color) {
    if (w <= 0) return;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, h / 2);
    ctx.fill();
  }

  // Accelerator bar filling from the left, with the pedal percentage at its right end.
  function drawAcceleratorBar(ctx, x, w, y, s, record) {
    const h = 5 * s;
    const labelW = 44 * s;
    const percent = Math.round(U.clamp(record.accelerator, 0, 100));
    fillBar(ctx, x, y - h / 2, w - labelW, h, TRACK);
    fillBar(ctx, x, y - h / 2, (w - labelW) * (percent / 100), h, GREEN);
    ctx.fillStyle = percent > 0 ? TEXT : SUB;
    ctx.font = `500 ${12 * s}px ${FONT}`;
    ctx.textAlign = 'right';
    ctx.fillText(`${percent}%`, x + w, y + s);
  }

  // Brake lamp icon (disc between two arcs), drawn in the same line style as the wheel.
  function drawBrakeIcon(ctx, cx, cy, r, active, s) {
    const color = active ? RED : SUB;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = (active ? 2.6 : 2.2) * s;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.62, 0, Math.PI * 2);
    ctx.stroke();
    if (active) {
      ctx.fillStyle = color;
      ctx.fill();
    }
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.05, Math.PI * 0.72, Math.PI * 1.28);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.05, -Math.PI * 0.28, Math.PI * 0.28);
    ctx.stroke();
    ctx.restore();
  }

  function drawHud(ctx, s, x, y, info, options) {
    const record = info.telemetry;
    panel(ctx, x, y, HUD_W * s, HUD_H * s, 16 * s);
    const blinkOn = (info.realTime.getTime() % BLINK_PERIOD_MS) < BLINK_PERIOD_MS * 0.55;
    const topY = y + 38 * s;
    ctx.textBaseline = 'middle';

    // Gears on the left
    const gear = GEARS[record.gear] || '';
    ctx.textAlign = 'center';
    GEAR_ROW.forEach((g, i) => {
      const selected = g === gear;
      ctx.fillStyle = selected ? TEXT : DIM;
      ctx.font = `${selected ? 600 : 500} ${15 * s}px ${FONT}`;
      ctx.fillText(g, x + (26 + i * 20) * s, topY);
    });

    // Speed flanked by blinkers in the middle
    const speedX = x + 200 * s;
    ctx.fillStyle = TEXT;
    ctx.font = `500 ${46 * s}px ${FONT}`;
    ctx.textAlign = 'right';
    ctx.fillText(String(Math.round(speedValue(record, options.unit))), speedX + 18 * s, topY);
    ctx.fillStyle = SUB;
    ctx.font = `400 ${12 * s}px ${FONT}`;
    ctx.textAlign = 'left';
    ctx.fillText(options.unit === 'mph' ? 'mph' : 'km/h', speedX + 24 * s, topY + 10 * s);
    arrow(ctx, speedX - 84 * s, topY, 11 * s, -1, record.blinkerLeft && blinkOn ? GREEN : DIM);
    arrow(ctx, speedX + 84 * s, topY, 11 * s, 1, record.blinkerRight && blinkOn ? GREEN : DIM);

    // Steering wheel above brake status on the right, so the panel stays narrow
    const columnX = x + (HUD_W - 92) * s;
    ctx.fillStyle = PANEL_LINE;
    ctx.fillRect(columnX - 14 * s, y + 14 * s, Math.max(1, s), 50 * s);
    ctx.font = `500 ${12 * s}px ${FONT}`;
    drawWheel(ctx, columnX + 10 * s, y + 24 * s, 9 * s, record.steering, !!AUTOPILOT[record.autopilot], s);
    ctx.fillStyle = SUB;
    ctx.textAlign = 'left';
    ctx.fillText(`${Math.round(record.steering)}°`, columnX + 26 * s, y + 25 * s);
    drawBrakeIcon(ctx, columnX + 10 * s, y + 54 * s, 9 * s, record.brake, s);
    ctx.fillStyle = record.brake ? RED : SUB;
    ctx.fillText(TCV.t('hud.brake'), columnX + 26 * s, y + 55 * s);

    drawAcceleratorBar(ctx, x + 20 * s, (HUD_W - 40) * s, y + (HUD_H - 22) * s, s, record);
  }

  // Web Mercator at zoom 0, in 256-unit world coordinates; keeps the track's shape true to the map.
  function project(lat, lon) {
    const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat));
    const rad = (clampedLat * Math.PI) / 180;
    return [((lon + 180) / 360) * 256, ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 256];
  }

  // View cache keyed by track identity and length (the track grows while telemetry loads).
  let trackViewCache = { track: null, length: 0, view: null };

  // Centre and scale (reference units per world unit) that fit the whole track in the panel.
  function trackView(track) {
    if (trackViewCache.track === track && trackViewCache.length === track.length) return trackViewCache.view;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of track) {
      const [px, py] = project(p.lat, p.lon);
      minX = Math.min(minX, px);
      maxX = Math.max(maxX, px);
      minY = Math.min(minY, py);
      maxY = Math.max(maxY, py);
    }
    const span = Math.max(maxX - minX, maxY - minY, 1e-9);
    const view = { centerX: (minX + maxX) / 2, centerY: (minY + maxY) / 2, scale: U.clamp(MAP_FIT / span, MAP_MIN_SCALE, MAP_MAX_SCALE) };
    trackViewCache = { track, length: track.length, view };
    return view;
  }

  function drawMap(ctx, s, x, y, info, options) {
    const track = info.track;
    const size = MAP_PANEL * s;
    const radius = 14 * s;
    panel(ctx, x, y, size, size, radius);
    const view = trackView(track);
    const basemap = options.basemap ? TCV.basemap.image(view) : null;
    const pixelsPerWorld = s * view.scale;
    const cx = x + size / 2;
    const cy = y + size / 2;
    const toCanvas = (lat, lon) => {
      const [wx, wy] = project(lat, lon);
      return [cx + (wx - view.centerX) * pixelsPerWorld, cy + (wy - view.centerY) * pixelsPerWorld];
    };
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, size, size, radius);
    ctx.clip();
    // The basemap image covers the whole panel square, centred on the same view as the track.
    if (basemap) ctx.drawImage(basemap, x, y, size, size);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.lineWidth = 3 * s;
    ctx.strokeStyle = basemap ? 'rgba(255,255,255,0.6)' : 'rgba(255,255,255,0.28)';
    ctx.beginPath();
    track.forEach((p, i) => {
      const [px, py] = toCanvas(p.lat, p.lon);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.stroke();
    ctx.strokeStyle = ACCENT;
    ctx.beginPath();
    let started = false;
    for (const p of track) {
      if (p.t > info.time) break;
      const [px, py] = toCanvas(p.lat, p.lon);
      if (!started) {
        ctx.moveTo(px, py);
        started = true;
      } else {
        ctx.lineTo(px, py);
      }
    }
    ctx.stroke();

    const record = info.telemetry;
    if (hasFix(record)) {
      const [px, py] = toCanvas(record.lat, record.lon);
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate((record.heading * Math.PI) / 180);
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = 'rgba(0,0,0,0.7)';
      ctx.lineWidth = 1.5 * s;
      ctx.beginPath();
      ctx.moveTo(0, -11 * s);
      ctx.lineTo(7 * s, 8 * s);
      ctx.lineTo(0, 4 * s);
      ctx.lineTo(-7 * s, 8 * s);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
    ctx.fillStyle = MUTED;
    ctx.font = `600 ${12 * s}px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', x + size - 16 * s, y + 16 * s);
    if (options.basemap) {
      // OpenStreetMap's ODbL and OpenFreeMap's terms require attribution, also in exported video.
      const barH = 15 * s;
      ctx.fillStyle = 'rgba(8,8,10,0.6)';
      ctx.fillRect(x, y + size - barH, size, barH);
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
      ctx.font = `500 ${8.5 * s}px ${FONT}`;
      ctx.fillText(TCV.basemap.ATTRIBUTION, cx, y + size - barH / 2, size - 8 * s);
    }
    ctx.restore();
  }

  // Base scale for overlays on a W x H canvas, including the user's text-size multiplier.
  function baseScale(W, H, options) {
    return Math.min(W / 1920, H / 1080) * (options.overlayScale || 1);
  }

  // Computes where each visible panel goes, in canvas pixels. `options.panels` holds user
  // positions as fractions of the canvas plus a per-panel scale; panels are kept on-canvas.
  function layoutPanels(ctx, W, H, info, options) {
    if (!info) return [];
    const base = baseScale(W, H, options);
    const margin = 24 * base;
    const custom = options.panels || {};
    const result = [];
    const add = (id, unitW, unitH, defaultX, defaultY) => {
      const position = custom[id];
      const k = base * (position && position.scale ? position.scale : 1);
      const w = unitW * k;
      const h = unitH * k;
      const x = position ? position.x * W : defaultX(w);
      const y = position ? position.y * H : defaultY(h);
      result.push({ id, k, w, h, x: U.clamp(x, 0, Math.max(0, W - w)), y: U.clamp(y, 0, Math.max(0, H - h)) });
    };
    if (options.showTime && info.realTime) {
      const size = measureTime(ctx, info);
      add('time', size.w, size.h, () => margin, () => margin);
    }
    if (options.showHud && info.telemetry) add('hud', HUD_W, HUD_H, (w) => (W - w) / 2, (h) => H - margin - h);
    if (options.showMap && info.track && info.track.length > 1) {
      add('map', MAP_PANEL, MAP_PANEL, () => margin, (h) => H - margin - h);
    }
    return result;
  }

  function draw(ctx, info, options, panels) {
    if (!info) return;
    ctx.save();
    for (const p of panels) {
      if (p.id === 'time') drawTime(ctx, p.k, p.x, p.y, info);
      else if (p.id === 'hud') drawHud(ctx, p.k, p.x, p.y, info, options);
      else if (p.id === 'map') drawMap(ctx, p.k, p.x, p.y, info, options);
    }
    ctx.restore();
  }

  TCV.overlay = { draw, layoutPanels, baseScale, speedValue, trackView, GEARS, AUTOPILOT };
})();
