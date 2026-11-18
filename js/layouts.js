'use strict';
// Layout definitions. Units are native repeater pixels (1448x938), so a cell of U x V is 1:1.
(function () {
  const TCV = window.TCV;

  const U = 1448;
  const V = 938;
  const ASPECT = U / V;
  const GAP = 8;
  const PIP_MARGIN = 36;

  function others(main, cams) {
    return cams.filter((cam) => cam !== main);
  }

  function single(main) {
    return { width: 2 * U, height: 2 * V, cells: [{ cam: main, x: 0, y: 0, w: 2 * U, h: 2 * V, main: true }] };
  }

  const LAYOUTS = [
    {
      id: 'single',
      build: (main) => single(main),
    },
    {
      id: 'pip',
      build(main, cams) {
        const result = single(main);
        const rest = others(main, cams);
        const n = rest.length;
        if (!n) return result;
        const h = Math.min(0.42 * V, (result.height - PIP_MARGIN * (n + 1)) / n);
        const w = h * ASPECT;
        rest.forEach((cam, i) => {
          result.cells.push({ cam, x: result.width - PIP_MARGIN - w, y: PIP_MARGIN + i * (h + PIP_MARGIN), w, h, inset: true });
        });
        return result;
      },
    },
    {
      id: 'grid',
      build(main, cams) {
        const ordered = [main, ...others(main, cams)];
        const n = ordered.length;
        const cols = n <= 1 ? 1 : n === 2 ? 2 : n === 3 ? 3 : n === 4 ? 2 : 3;
        const rows = Math.ceil(n / cols);
        const cells = ordered.map((cam, i) => ({
          cam,
          x: (i % cols) * (U + GAP),
          y: Math.floor(i / cols) * (V + GAP),
          w: U,
          h: V,
          main: i === 0,
        }));
        return { width: cols * U + (cols - 1) * GAP, height: rows * V + (rows - 1) * GAP, cells, free: true };
      },
    },
    {
      id: 'physical',
      build(main, cams) {
        // Positions mirror where the cameras sit on the car; the main camera takes the top-center slot.
        const columns = [
          ['left_pillar', 'left_repeater'],
          ['front', 'back'],
          ['right_pillar', 'right_repeater'],
        ];
        if (main !== 'front') {
          for (const column of columns) {
            const index = column.indexOf(main);
            if (index >= 0) column[index] = 'front';
          }
          columns[1][0] = main;
        }
        const available = new Set(cams);
        const kept = columns.filter((column) => column.some((cam) => available.has(cam)));
        const rowsUsed = [0, 1].filter((row) => kept.some((column) => available.has(column[row])));
        const cells = [];
        kept.forEach((column, c) => {
          rowsUsed.forEach((row, r) => {
            const cam = column[row];
            cells.push({ cam: available.has(cam) ? cam : null, x: c * (U + GAP), y: r * (V + GAP), w: U, h: V, main: cam === main });
          });
        });
        return {
          width: kept.length * U + (kept.length - 1) * GAP,
          height: rowsUsed.length * V + (rowsUsed.length - 1) * GAP,
          cells,
          // Every camera cell can be moved and resized freely.
          free: true,
        };
      },
    },
  ];

  function get(id) {
    return LAYOUTS.find((layout) => layout.id === id) || LAYOUTS[0];
  }

  function camerasOf(layout) {
    return [...new Set(layout.cells.map((cell) => cell.cam).filter(Boolean))];
  }

  function isMovable(layout, cell) {
    return !!cell.cam && (!!layout.free || !!cell.inset);
  }

  // Applies saved per-camera rectangles (fractions of the layout size) and stacking order;
  // fixed cells stay underneath, the most recently dragged camera ends up on top.
  function arrange(layout, arrangement) {
    if (!arrangement) return layout;
    const rects = arrangement.cams || {};
    const order = arrangement.order || [];
    const cells = layout.cells.map((cell) => {
      const rect = isMovable(layout, cell) ? rects[cell.cam] : null;
      if (!rect) return cell;
      return { ...cell, x: rect.x * layout.width, y: rect.y * layout.height, w: rect.w * layout.width, h: rect.h * layout.height };
    });
    const rank = (cell) => (isMovable(layout, cell) ? order.indexOf(cell.cam) : -2);
    cells.sort((a, b) => rank(a) - rank(b));
    return { ...layout, cells };
  }

  // Small SVG preview generated from the real layout geometry so icons never drift from output.
  function iconSvg(definition) {
    const result = definition.build('front', TCV.CAMERA_IDS);
    const boxW = 48;
    const boxH = 32;
    const scale = Math.min(boxW / result.width, boxH / result.height);
    const ox = (boxW - result.width * scale) / 2;
    const oy = (boxH - result.height * scale) / 2;
    const rects = result.cells
      .map((cell) => {
        const cls = cell.main ? 'icon-main' : 'icon-cell';
        const x = (ox + cell.x * scale).toFixed(1);
        const y = (oy + cell.y * scale).toFixed(1);
        const w = Math.max(1, cell.w * scale - 0.6).toFixed(1);
        const h = Math.max(1, cell.h * scale - 0.6).toFixed(1);
        return `<rect class="${cls}" x="${x}" y="${y}" width="${w}" height="${h}" rx="1"/>`;
      })
      .join('');
    return `<svg viewBox="0 0 ${boxW} ${boxH}" aria-hidden="true">${rects}</svg>`;
  }

  TCV.LAYOUTS = LAYOUTS;
  TCV.layouts = { get, camerasOf, iconSvg, isMovable, arrange };
})();
