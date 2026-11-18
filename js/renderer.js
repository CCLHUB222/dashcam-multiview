'use strict';
// Composites camera sources into a layout and applies overlays.
(function () {
  const TCV = window.TCV;

  const FONT = '"Segoe UI", "Microsoft JhengHei", system-ui, sans-serif';
  const HIGHLIGHT = '#4f7bff';

  function drawSource(ctx, source, x, y, w, h) {
    const sourceAspect = source.width / source.height;
    const targetAspect = w / h;
    let sx = 0;
    let sy = 0;
    let sw = source.width;
    let sh = source.height;
    if (sourceAspect > targetAspect) {
      sw = sh * targetAspect;
      sx = (source.width - sw) / 2;
    } else {
      sh = sw / targetAspect;
      sy = (source.height - sh) / 2;
    }
    ctx.drawImage(source.image, sx, sy, sw, sh, x, y, w, h);
  }

  function labelSize(ctx, text, s) {
    ctx.font = `600 ${15 * s}px ${FONT}`;
    return { w: ctx.measureText(text).width + 20 * s, h: 26 * s };
  }

  function drawLabel(ctx, text, x, y, s) {
    const { w, h } = labelSize(ctx, text, s);
    ctx.fillStyle = 'rgba(8,8,10,0.62)';
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 6 * s);
    ctx.fill();
    ctx.fillStyle = '#eaeaea';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + 10 * s, y + h / 2 + 0.5);
  }

  function intersects(a, b) {
    return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  }

  // Pushes the label below any overlay panel covering it, as long as it stays inside its cell.
  function placeLabel(label, panels, cellBottom, gap) {
    for (let pass = 0; pass < panels.length; pass++) {
      const blocker = panels.find((p) => intersects(label, p));
      if (!blocker) break;
      const below = blocker.y + blocker.h + gap;
      if (below + label.h > cellBottom) break;
      label.y = below;
    }
    return label;
  }

  function drawHighlight(ctx, rect, handle, s) {
    ctx.save();
    ctx.strokeStyle = HIGHLIGHT;
    ctx.lineWidth = Math.max(1.5, 2 * s);
    ctx.setLineDash([8 * s, 6 * s]);
    ctx.strokeRect(rect.x + 1, rect.y + 1, rect.w - 2, rect.h - 2);
    ctx.setLineDash([]);
    ctx.fillStyle = HIGHLIGHT;
    ctx.fillRect(rect.x + rect.w - handle, rect.y + rect.h - handle, handle, handle);
    ctx.restore();
  }

  // Returns the overlay panel rectangles (canvas pixels) so the preview can hit-test them.
  // options.liveCams (preview only): cameras shown by <video> elements under a transparent canvas;
  // their cells are cleared instead of drawn, since copying large frames into a canvas is too slow.
  function render(ctx, W, H, layout, getSource, options, info) {
    const liveCams = options.liveCams || null;
    if (liveCams) {
      ctx.clearRect(0, 0, W, H);
    } else {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
    }
    const scale = W / layout.width;
    const s = TCV.overlay.baseScale(W, H, options);
    const panels = TCV.overlay.layoutPanels(ctx, W, H, info, options);
    for (const cell of layout.cells) {
      const x = cell.x * scale;
      const y = cell.y * scale;
      const w = cell.w * scale;
      const h = cell.h * scale;
      const source = cell.cam && !(liveCams && liveCams.has(cell.cam)) ? getSource(cell.cam) : null;
      if (liveCams && liveCams.has(cell.cam)) {
        // Punch a hole so the video element beneath shows; this also hides anything drawn by cells below.
        ctx.clearRect(x, y, w, h);
      } else if (source && source.width > 0) {
        drawSource(ctx, source, x, y, w, h);
      } else {
        ctx.fillStyle = '#0c0c0e';
        ctx.fillRect(x, y, w, h);
        if (!cell.cam || (source === null && options.markMissing)) {
          ctx.fillStyle = 'rgba(255,255,255,0.25)';
          ctx.font = `500 ${18 * s}px ${FONT}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(TCV.t('cell.noVideo'), x + w / 2, y + h / 2);
        }
      }
      if (cell.inset) {
        ctx.strokeStyle = 'rgba(255,255,255,0.55)';
        ctx.lineWidth = Math.max(1, 2 * s);
        ctx.strokeRect(x, y, w, h);
      }
      if (options.showLabels && cell.cam && layout.cells.length > 1) {
        const text = TCV.cameraLabel(cell.cam);
        const size = labelSize(ctx, text, s);
        const label = placeLabel({ x: x + 12 * s, y: y + 12 * s, w: size.w, h: size.h }, panels, y + h, 8 * s);
        drawLabel(ctx, text, label.x, label.y, s);
      }
    }
    TCV.overlay.draw(ctx, info, options, panels);

    const target = options.highlight;
    if (target) {
      let rect = null;
      if (target.kind === 'panel') rect = panels.find((p) => p.id === target.id) || null;
      else {
        const cell = layout.cells.find((c) => c.cam === target.id);
        if (cell) rect = { x: cell.x * scale, y: cell.y * scale, w: cell.w * scale, h: cell.h * scale };
      }
      if (rect) drawHighlight(ctx, rect, options.handleSize || 12, s);
    }
    return panels;
  }

  TCV.renderer = { render };
})();
