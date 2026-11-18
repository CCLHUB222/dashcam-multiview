'use strict';
// Canvas timeline: speed graph, brake / blinker events, segment ticks, in/out range and playhead.
(function () {
  const TCV = window.TCV;
  const U = TCV.util;

  const COLORS = {
    track: '#121214',
    segment: 'rgba(255,255,255,0.08)',
    speedFill: 'rgba(79,123,255,0.22)',
    speedLine: '#4f7bff',
    brake: '#ff4d4f',
    blinker: '#f5a524',
    range: 'rgba(79,123,255,0.14)',
    rangeEdge: '#4f7bff',
    outside: 'rgba(0,0,0,0.55)',
    playhead: '#ffffff',
    text: 'rgba(255,255,255,0.45)',
    hover: 'rgba(255,255,255,0.35)',
  };
  const FONT = '"Segoe UI", "Microsoft JhengHei", system-ui, sans-serif';

  class Timeline {
    constructor(canvas, { onSeek }) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.onSeek = onSeek;
      this.session = null;
      this.inPoint = null;
      this.outPoint = null;
      this.hoverX = null;
      this.dragging = false;
      this.graphCache = null;

      canvas.addEventListener('pointerdown', (event) => {
        if (!this.session) return;
        this.dragging = true;
        canvas.setPointerCapture(event.pointerId);
        this.seekFromEvent(event);
      });
      canvas.addEventListener('pointermove', (event) => {
        this.hoverX = this.localX(event);
        if (this.dragging) this.seekFromEvent(event);
      });
      canvas.addEventListener('pointerup', () => {
        this.dragging = false;
      });
      canvas.addEventListener('pointerleave', () => {
        this.hoverX = null;
      });
    }

    setSession(session) {
      this.session = session;
      this.graphCache = null;
    }

    setRange(inPoint, outPoint) {
      this.inPoint = inPoint;
      this.outPoint = outPoint;
    }

    timeAtX(x) {
      const width = this.canvas.clientWidth;
      return U.clamp(x / width, 0, 1) * this.session.duration;
    }

    // Pointer x in the canvas's own CSS pixels; offsetX is unreliable under CSS zoom (UI scale).
    localX(event) {
      const rect = this.canvas.getBoundingClientRect();
      return ((event.clientX - rect.left) / rect.width) * this.canvas.clientWidth;
    }

    seekFromEvent(event) {
      this.onSeek(this.timeAtX(this.localX(event)));
    }

    resize() {
      const dpr = (window.devicePixelRatio || 1) * (TCV.uiScale || 1);
      const w = Math.round(this.canvas.clientWidth * dpr);
      const h = Math.round(this.canvas.clientHeight * dpr);
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
        this.graphCache = null;
      }
      return dpr;
    }

    // Per-pixel speed maxima and event flags, recomputed only when width or telemetry changes.
    buildGraph(width) {
      const telemetry = this.session.telemetry;
      const count = telemetry ? telemetry.records.length : 0;
      if (this.graphCache && this.graphCache.width === width && this.graphCache.count === count) return this.graphCache;
      const speed = new Float32Array(width);
      const brake = new Uint8Array(width);
      const blinker = new Uint8Array(width);
      if (count) {
        const duration = this.session.duration;
        for (const record of telemetry.records) {
          const px = Math.min(width - 1, Math.floor((record.t / duration) * width));
          if (record.speed > speed[px]) speed[px] = record.speed;
          if (record.brake) brake[px] = 1;
          if (record.blinkerLeft || record.blinkerRight) blinker[px] = 1;
        }
      }
      this.graphCache = { width, count, speed, brake, blinker, maxSpeed: telemetry ? Math.max(telemetry.maxSpeed, 5) : 1 };
      return this.graphCache;
    }

    draw(time) {
      const ctx = this.ctx;
      const dpr = this.resize();
      const W = this.canvas.width;
      const H = this.canvas.height;
      ctx.clearRect(0, 0, W, H);
      if (!this.session) return;
      const duration = this.session.duration;
      const xOf = (t) => (t / duration) * W;

      const labelH = 16 * dpr;
      const trackTop = labelH + 2 * dpr;
      const trackH = H - trackTop - 12 * dpr;
      const eventY = trackTop + trackH + 4 * dpr;

      ctx.fillStyle = COLORS.track;
      ctx.beginPath();
      ctx.roundRect(0, trackTop, W, trackH, 6 * dpr);
      ctx.fill();

      // Speed graph
      const graph = this.buildGraph(W);
      if (graph.count) {
        ctx.beginPath();
        ctx.moveTo(0, trackTop + trackH);
        for (let x = 0; x < W; x++) {
          ctx.lineTo(x, trackTop + trackH - (graph.speed[x] / graph.maxSpeed) * (trackH - 6 * dpr));
        }
        ctx.lineTo(W, trackTop + trackH);
        ctx.closePath();
        ctx.fillStyle = COLORS.speedFill;
        ctx.fill();
        ctx.beginPath();
        for (let x = 0; x < W; x++) {
          const y = trackTop + trackH - (graph.speed[x] / graph.maxSpeed) * (trackH - 6 * dpr);
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = COLORS.speedLine;
        ctx.lineWidth = 1.5 * dpr;
        ctx.stroke();
        for (let x = 0; x < W; x++) {
          if (graph.brake[x]) {
            ctx.fillStyle = COLORS.brake;
            ctx.fillRect(x, eventY, 1, 3 * dpr);
          }
          if (graph.blinker[x]) {
            ctx.fillStyle = COLORS.blinker;
            ctx.fillRect(x, eventY + 4 * dpr, 1, 3 * dpr);
          }
        }
      }

      // Segment boundaries
      ctx.fillStyle = COLORS.segment;
      for (const segment of this.session.segments.slice(1)) {
        ctx.fillRect(Math.round(xOf(segment.offset)), trackTop, Math.max(1, dpr), trackH);
      }

      // In / out range
      if (this.inPoint !== null || this.outPoint !== null) {
        const a = xOf(this.inPoint !== null ? this.inPoint : 0);
        const b = xOf(this.outPoint !== null ? this.outPoint : duration);
        ctx.fillStyle = COLORS.outside;
        ctx.fillRect(0, trackTop, a, trackH);
        ctx.fillRect(b, trackTop, W - b, trackH);
        ctx.fillStyle = COLORS.range;
        ctx.fillRect(a, trackTop, b - a, trackH);
        ctx.fillStyle = COLORS.rangeEdge;
        ctx.fillRect(a - dpr, trackTop, 2 * dpr, trackH);
        ctx.fillRect(b - dpr, trackTop, 2 * dpr, trackH);
      }

      // Time labels
      ctx.font = `${11 * dpr}px ${FONT}`;
      ctx.fillStyle = COLORS.text;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillText(U.formatTime(TCV.sessions.realTimeAt(this.session, 0)), 0, labelH / 2);
      ctx.textAlign = 'right';
      ctx.fillText(U.formatTime(TCV.sessions.realTimeAt(this.session, duration)), W, labelH / 2);

      // Hover
      if (this.hoverX !== null && !this.dragging) {
        const hx = this.hoverX * dpr;
        ctx.fillStyle = COLORS.hover;
        ctx.fillRect(hx, trackTop, dpr, trackH);
        const label = U.formatTime(TCV.sessions.realTimeAt(this.session, this.timeAtX(this.hoverX)));
        ctx.textAlign = U.clamp(hx, 40 * dpr, W - 40 * dpr) === hx ? 'center' : hx < W / 2 ? 'left' : 'right';
        ctx.fillStyle = '#ddd';
        ctx.fillText(label, hx, labelH / 2);
      }

      // Playhead
      const px = xOf(time);
      ctx.fillStyle = COLORS.playhead;
      ctx.fillRect(px - dpr, trackTop - 2 * dpr, 2 * dpr, trackH + 4 * dpr);
      ctx.beginPath();
      ctx.arc(px, trackTop - 2 * dpr, 4 * dpr, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  TCV.Timeline = Timeline;
})();
