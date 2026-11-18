'use strict';
// Optional online basemap for the GPS panel: OpenFreeMap vector tiles (OpenMapTiles schema, data from
// OpenStreetMap), decoded and drawn by this file so no third-party code is needed.
(function () {
  const TCV = window.TCV;

  const TILEJSON_URL = 'https://tiles.openfreemap.org/planet';
  // Required by OpenFreeMap / OpenMapTiles / OpenStreetMap (ODbL), including in exported video.
  const ATTRIBUTION = '© OpenMapTiles © OpenStreetMap';
  const MAX_ZOOM = 14;
  // OpenFreeMap's terms allow at most 4 parallel requests.
  const MAX_CONCURRENT = 4;
  const RETRY_MS = 15000;
  const MAX_CACHE = 200;
  // The map is drawn once into a square of this many pixels (covering the whole GPS panel) and then
  // scaled onto the overlay, so playback and export only blit an image.
  const RENDER_PX = 640;
  // Panel size in 1920-wide reference units; must match the GPS panel in overlay.js.
  const PANEL_UNITS = 220;

  // Dark style matching the app. Widths are in reference units (scaled with the render).
  const COLORS = {
    background: '#17181c',
    water: '#1d2836',
    green: 'rgba(70, 105, 70, 0.30)',
    minor: '#34373e',
    medium: '#454952',
    major: '#5b606c',
  };
  const GREEN_CLASSES = new Set(['wood', 'forest', 'grass', 'park', 'meadow', 'farmland', 'scrub', 'wetland']);
  const ROAD_STYLES = [
    { classes: ['service', 'track'], color: COLORS.minor, width: 0.35 },
    { classes: ['minor', 'tertiary'], color: COLORS.minor, width: 0.6 },
    { classes: ['secondary', 'primary'], color: COLORS.medium, width: 0.9 },
    { classes: ['trunk', 'motorway'], color: COLORS.major, width: 1.25 },
  ];
  // Buildings are left out: invisible at panel size, yet most of the geometry in city tiles.
  const WANTED_LAYERS = new Set(['water', 'waterway', 'landcover', 'park', 'transportation']);

  let templatePromise = null;
  const tiles = new Map(); // key -> { state: 'loading'|'ok'|'error', layers, failedAt }
  const queue = [];
  let active = 0;
  let rendered = { key: null, ready: -1, canvas: null };

  // ---------- Protobuf / Mapbox Vector Tile decoding ----------
  class Reader {
    constructor(bytes, start = 0, end = bytes.length) {
      this.bytes = bytes;
      this.pos = start;
      this.end = end;
    }
    varint() {
      let result = 0;
      let shift = 0;
      for (;;) {
        const byte = this.bytes[this.pos++];
        result += (byte & 0x7f) * 2 ** shift;
        if (byte < 0x80) return result;
        shift += 7;
      }
    }
    // Returns [field, wireType], or null at the end.
    tag() {
      if (this.pos >= this.end) return null;
      const value = this.varint();
      return [Math.floor(value / 8), value & 7];
    }
    sub() {
      const length = this.varint();
      const reader = new Reader(this.bytes, this.pos, this.pos + length);
      this.pos += length;
      return reader;
    }
    string() {
      const reader = this.sub();
      return new TextDecoder().decode(this.bytes.subarray(reader.pos, reader.end));
    }
    skip(wireType) {
      if (wireType === 0) this.varint();
      else if (wireType === 1) this.pos += 8;
      else if (wireType === 2) this.pos += this.varint();
      else if (wireType === 5) this.pos += 4;
    }
    packed() {
      const reader = this.sub();
      const values = [];
      while (reader.pos < reader.end) values.push(reader.varint());
      return values;
    }
  }

  function zigzag(value) {
    return value % 2 === 1 ? -(value + 1) / 2 : value / 2;
  }

  function decodeValue(reader) {
    let value = null;
    for (let tag; (tag = reader.tag()); ) {
      const [field, wireType] = tag;
      if (field === 1) value = reader.string();
      else if (field === 7) value = reader.varint() !== 0;
      else if (field >= 4 && field <= 6) value = reader.varint();
      else reader.skip(wireType);
    }
    return value;
  }

  // Geometry as rings/lines of [x, y] in tile extent units.
  function decodeGeometry(commands) {
    const parts = [];
    let current = null;
    let x = 0;
    let y = 0;
    for (let i = 0; i < commands.length; ) {
      const command = commands[i] & 7;
      const count = commands[i] >> 3;
      i++;
      if (command === 7) {
        if (current && current.length) current.push(current[0]);
        continue;
      }
      for (let n = 0; n < count; n++) {
        x += zigzag(commands[i++]);
        y += zigzag(commands[i++]);
        if (command === 1) {
          current = [];
          parts.push(current);
        }
        current.push([x, y]);
      }
    }
    return parts;
  }

  // Keeps only the layers and the "class" property this style draws.
  function decodeTile(buffer) {
    const tile = new Reader(new Uint8Array(buffer));
    const layers = {};
    for (let tag; (tag = tile.tag()); ) {
      if (tag[0] !== 3) {
        tile.skip(tag[1]);
        continue;
      }
      const layer = tile.sub();
      let name = '';
      let extent = 4096;
      const keys = [];
      const values = [];
      const rawFeatures = [];
      for (let lt; (lt = layer.tag()); ) {
        const [field, wireType] = lt;
        if (field === 1) name = layer.string();
        else if (field === 2) rawFeatures.push(layer.sub());
        else if (field === 3) keys.push(layer.string());
        else if (field === 4) values.push(decodeValue(layer.sub()));
        else if (field === 5) extent = layer.varint();
        else layer.skip(wireType);
      }
      if (!WANTED_LAYERS.has(name)) continue;
      const classKey = keys.indexOf('class');
      const features = [];
      for (const feature of rawFeatures) {
        let type = 0;
        let tags = [];
        let geometry = [];
        for (let ft; (ft = feature.tag()); ) {
          const [field, wireType] = ft;
          if (field === 2) tags = feature.packed();
          else if (field === 3) type = feature.varint();
          else if (field === 4) geometry = feature.packed();
          else feature.skip(wireType);
        }
        let featureClass = null;
        for (let i = 0; i + 1 < tags.length; i += 2) {
          if (tags[i] === classKey) featureClass = values[tags[i + 1]];
        }
        features.push({ type, featureClass, parts: decodeGeometry(geometry) });
      }
      layers[name] = { extent, features };
    }
    return layers;
  }

  // ---------- Tile loading ----------
  function template() {
    if (!templatePromise) {
      templatePromise = fetch(TILEJSON_URL, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' })
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.json();
        })
        .then((json) => json.tiles[0])
        .catch((err) => {
          // Allow a later retry instead of caching the failure forever.
          templatePromise = null;
          throw err;
        });
    }
    return templatePromise;
  }

  function pump() {
    while (active < MAX_CONCURRENT && queue.length) {
      const job = queue.shift();
      active++;
      template()
        .then((url) => fetch(url.replace('{z}', job.z).replace('{x}', job.x).replace('{y}', job.y), { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' }))
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.arrayBuffer();
        })
        .then((buffer) => {
          job.entry.layers = decodeTile(buffer);
          job.entry.state = 'ok';
        })
        .catch(() => {
          job.entry.state = 'error';
          job.entry.failedAt = performance.now();
        })
        .finally(() => {
          active--;
          job.resolve();
          pump();
        });
    }
  }

  function evict() {
    if (tiles.size <= MAX_CACHE) return;
    for (const [key, entry] of tiles) {
      if (entry.state === 'loading') continue;
      tiles.delete(key);
      if (tiles.size <= MAX_CACHE) break;
    }
  }

  // Returns the cache entry, starting (or retrying) the download when needed.
  function request(z, x, y) {
    const key = `${z}/${x}/${y}`;
    let entry = tiles.get(key);
    if (entry && !(entry.state === 'error' && performance.now() - entry.failedAt > RETRY_MS)) return entry;
    entry = { state: 'loading', layers: null, failedAt: 0, promise: null };
    entry.promise = new Promise((resolve) => queue.push({ z, x, y, entry, resolve }));
    tiles.set(key, entry);
    evict();
    pump();
    return entry;
  }

  // ---------- Geometry of the panel ----------
  // view: { centerX, centerY, scale } in zoom-0 world units (256 per world) as used by overlay.js.
  function pixelsPerWorld(view) {
    return (view.scale * RENDER_PX) / PANEL_UNITS;
  }

  function zoomFor(view) {
    return Math.max(0, Math.min(MAX_ZOOM, Math.floor(Math.log2(pixelsPerWorld(view)))));
  }

  function tilesFor(view) {
    const z = zoomFor(view);
    const count = 2 ** z;
    const tileWorld = 256 / count;
    const half = PANEL_UNITS / 2 / view.scale;
    const x0 = Math.floor((view.centerX - half) / tileWorld);
    const x1 = Math.floor((view.centerX + half) / tileWorld);
    const y0 = Math.max(0, Math.floor((view.centerY - half) / tileWorld));
    const y1 = Math.min(count - 1, Math.floor((view.centerY + half) / tileWorld));
    const list = [];
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) list.push({ z, x: tx, y: ty, wrapX: ((tx % count) + count) % count });
    }
    return list;
  }

  // ---------- Drawing ----------
  // Points closer than MIN_STEP_PX to the previous one are skipped: z14 tiles carry far more
  // detail than a ~220-unit panel can show, and path building dominates the render time.
  const MIN_STEP_PX = 1;

  function tracePath(ctx, parts, toCanvas, close) {
    for (const part of parts) {
      let lastX = 0;
      let lastY = 0;
      for (let i = 0; i < part.length; i++) {
        const [cx, cy] = toCanvas(part[i][0], part[i][1]);
        if (i === 0) {
          ctx.moveTo(cx, cy);
        } else if (i === part.length - 1 || Math.abs(cx - lastX) + Math.abs(cy - lastY) >= MIN_STEP_PX) {
          ctx.lineTo(cx, cy);
        } else {
          continue;
        }
        lastX = cx;
        lastY = cy;
      }
      if (close) ctx.closePath();
    }
  }

  function drawLayer(ctx, loaded, layerName, filter, paint) {
    for (const { tile, layers } of loaded) {
      const layer = layers[layerName];
      if (!layer) continue;
      const toCanvas = tile.toCanvas(layer.extent);
      ctx.beginPath();
      for (const feature of layer.features) {
        if (filter(feature)) tracePath(ctx, feature.parts, toCanvas, feature.type === 3);
      }
      paint(ctx);
    }
  }

  function render(view, entries) {
    const canvas = rendered.canvas || document.createElement('canvas');
    canvas.width = RENDER_PX;
    canvas.height = RENDER_PX;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, RENDER_PX, RENDER_PX);
    const ppw = pixelsPerWorld(view);
    const unit = RENDER_PX / PANEL_UNITS;
    const loaded = entries
      .filter(({ entry }) => entry.state === 'ok')
      .map(({ tile, entry }) => {
        const tileWorld = 256 / 2 ** tile.z;
        const originX = (tile.x * tileWorld - view.centerX) * ppw + RENDER_PX / 2;
        const originY = (tile.y * tileWorld - view.centerY) * ppw + RENDER_PX / 2;
        const tileScale = tileWorld * ppw;
        return {
          layers: entry.layers,
          tile: { toCanvas: (extent) => (px, py) => [originX + (px / extent) * tileScale, originY + (py / extent) * tileScale] },
        };
      });
    const fill = (color) => (c) => {
      c.fillStyle = color;
      c.fill('evenodd');
    };
    const stroke = (color, width) => (c) => {
      c.strokeStyle = color;
      c.lineWidth = width * unit;
      c.lineCap = 'round';
      c.lineJoin = 'round';
      c.stroke();
    };
    drawLayer(ctx, loaded, 'landcover', (f) => GREEN_CLASSES.has(f.featureClass), fill(COLORS.green));
    drawLayer(ctx, loaded, 'park', () => true, fill(COLORS.green));
    drawLayer(ctx, loaded, 'water', () => true, fill(COLORS.water));
    drawLayer(ctx, loaded, 'waterway', () => true, stroke(COLORS.water, 0.5));
    for (const style of ROAD_STYLES) {
      drawLayer(ctx, loaded, 'transportation', (f) => style.classes.includes(f.featureClass), stroke(style.color, style.width));
    }
    return canvas;
  }

  // Map image covering the GPS panel (drawn into its full square), or null before any tile arrives.
  // Missing tiles are requested; the image is redrawn as more of them arrive.
  function image(view) {
    const list = tilesFor(view);
    const entries = list.map((tile) => ({ tile, entry: request(tile.z, tile.wrapX, tile.y) }));
    const ready = entries.filter(({ entry }) => entry.state === 'ok').length;
    if (!ready) return null;
    const key = `${list[0].z}|${view.centerX}|${view.centerY}|${view.scale}`;
    if (rendered.key !== key || rendered.ready !== ready) {
      rendered = { key, ready, canvas: render(view, entries) };
    }
    return rendered.canvas;
  }

  // Downloads every tile the export will need; resolves with counts and never rejects.
  async function prefetch(view, timeoutMs) {
    const entries = tilesFor(view).map((tile) => request(tile.z, tile.wrapX, tile.y));
    const timeout = new Promise((resolve) => setTimeout(resolve, timeoutMs));
    await Promise.race([Promise.all(entries.map((entry) => entry.promise)), timeout]);
    const loaded = entries.filter((entry) => entry.state === 'ok').length;
    return { loaded, failed: entries.length - loaded };
  }

  // Summary for the UI: 'idle' | 'loading' | 'ok' | 'error'.
  function status() {
    let loading = 0;
    let ok = 0;
    let error = 0;
    for (const entry of tiles.values()) {
      if (entry.state === 'loading') loading++;
      else if (entry.state === 'ok') ok++;
      else error++;
    }
    if (loading) return 'loading';
    if (error && !ok) return 'error';
    return ok ? 'ok' : 'idle';
  }

  TCV.basemap = { ATTRIBUTION, PANEL_UNITS, image, prefetch, status, decodeTile };
})();
