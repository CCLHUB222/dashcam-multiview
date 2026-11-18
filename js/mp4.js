'use strict';
// Minimal MP4 demuxer: reads only the moov box to build the video sample table.
(function () {
  const TCV = window.TCV;

  function fourcc(bytes, offset) {
    return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  }

  function hex2(value) {
    return value.toString(16).padStart(2, '0');
  }

  async function readRange(file, start, end) {
    return new Uint8Array(await file.slice(start, end).arrayBuffer());
  }

  async function listTopLevelBoxes(file) {
    const boxes = [];
    let pos = 0;
    while (pos + 8 <= file.size) {
      const head = await readRange(file, pos, Math.min(file.size, pos + 16));
      const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
      let size = view.getUint32(0);
      const type = fourcc(head, 4);
      let headerSize = 8;
      if (size === 1) {
        size = view.getUint32(8) * 2 ** 32 + view.getUint32(12);
        headerSize = 16;
      } else if (size === 0) {
        size = file.size - pos;
      }
      if (size < headerSize) throw new Error(TCV.t('error.mp4Structure', { type }));
      boxes.push({ type, start: pos, size, headerSize });
      pos += size;
    }
    return boxes;
  }

  function childBoxes(bytes, view, start, end) {
    const out = [];
    let pos = start;
    while (pos + 8 <= end) {
      let size = view.getUint32(pos);
      const type = fourcc(bytes, pos + 4);
      let headerSize = 8;
      if (size === 1) {
        size = view.getUint32(pos + 8) * 2 ** 32 + view.getUint32(pos + 12);
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < headerSize || pos + size > end) break;
      out.push({ type, start: pos, end: pos + size, data: pos + headerSize });
      pos += size;
    }
    return out;
  }

  function findChild(bytes, view, parent, type) {
    return childBoxes(bytes, view, parent.data, parent.end).find((b) => b.type === type) || null;
  }

  function parseVideoTrack(bytes, view, mdia) {
    const mdhd = findChild(bytes, view, mdia, 'mdhd');
    const version = bytes[mdhd.data];
    const timescale = view.getUint32(mdhd.data + (version === 1 ? 20 : 12));

    const minf = findChild(bytes, view, mdia, 'minf');
    const stbl = minf && findChild(bytes, view, minf, 'stbl');
    if (!stbl) throw new Error(TCV.t('error.missingBox', { box: 'stbl' }));
    const boxes = {};
    for (const b of childBoxes(bytes, view, stbl.data, stbl.end)) boxes[b.type] = b;

    // Sample description: avc1 visual sample entry (fixed 78-byte body before child boxes).
    const entryStart = boxes.stsd.data + 8;
    const entrySize = view.getUint32(entryStart);
    const entryType = fourcc(bytes, entryStart + 4);
    if (entryType !== 'avc1' && entryType !== 'avc3') throw new Error(TCV.t('error.codec', { codec: entryType }));
    const width = view.getUint16(entryStart + 32);
    const height = view.getUint16(entryStart + 34);
    const avcC = childBoxes(bytes, view, entryStart + 86, entryStart + entrySize).find((b) => b.type === 'avcC');
    if (!avcC) throw new Error(TCV.t('error.missingBox', { box: 'avcC' }));
    const description = bytes.slice(avcC.data, avcC.end);
    const codec = `avc1.${hex2(description[1])}${hex2(description[2])}${hex2(description[3])}`;

    // Sample sizes.
    const stsz = boxes.stsz;
    const constantSize = view.getUint32(stsz.data + 4);
    const sampleCount = view.getUint32(stsz.data + 8);
    const sizes = new Uint32Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      sizes[i] = constantSize || view.getUint32(stsz.data + 12 + i * 4);
    }

    // Decode times from stts, composition offsets from ctts.
    const times = new Float64Array(sampleCount);
    let dts = 0;
    let sample = 0;
    const sttsCount = view.getUint32(boxes.stts.data + 4);
    for (let e = 0; e < sttsCount && sample < sampleCount; e++) {
      const count = view.getUint32(boxes.stts.data + 8 + e * 8);
      const delta = view.getUint32(boxes.stts.data + 12 + e * 8);
      for (let k = 0; k < count && sample < sampleCount; k++) {
        times[sample++] = dts;
        dts += delta;
      }
    }
    if (boxes.ctts) {
      const cttsCount = view.getUint32(boxes.ctts.data + 4);
      sample = 0;
      for (let e = 0; e < cttsCount && sample < sampleCount; e++) {
        const count = view.getUint32(boxes.ctts.data + 8 + e * 8);
        const offset = view.getInt32(boxes.ctts.data + 12 + e * 8);
        for (let k = 0; k < count && sample < sampleCount; k++) times[sample++] += offset;
      }
    }
    for (let i = 0; i < sampleCount; i++) times[i] /= timescale;

    // Chunk offsets -> per-sample file offsets.
    const chunkOffsets = [];
    if (boxes.stco) {
      const n = view.getUint32(boxes.stco.data + 4);
      for (let i = 0; i < n; i++) chunkOffsets.push(view.getUint32(boxes.stco.data + 8 + i * 4));
    } else if (boxes.co64) {
      const n = view.getUint32(boxes.co64.data + 4);
      for (let i = 0; i < n; i++) {
        const p = boxes.co64.data + 8 + i * 8;
        chunkOffsets.push(view.getUint32(p) * 2 ** 32 + view.getUint32(p + 4));
      }
    } else {
      throw new Error(TCV.t('error.missingBox', { box: 'stco' }));
    }
    const offsets = new Float64Array(sampleCount);
    const stscCount = view.getUint32(boxes.stsc.data + 4);
    sample = 0;
    for (let e = 0; e < stscCount; e++) {
      const p = boxes.stsc.data + 8 + e * 12;
      const firstChunk = view.getUint32(p);
      const perChunk = view.getUint32(p + 4);
      const nextFirst = e + 1 < stscCount ? view.getUint32(p + 12) : chunkOffsets.length + 1;
      for (let c = firstChunk; c < nextFirst && sample < sampleCount; c++) {
        let offset = chunkOffsets[c - 1];
        for (let k = 0; k < perChunk && sample < sampleCount; k++) {
          offsets[sample] = offset;
          offset += sizes[sample];
          sample++;
        }
      }
    }

    const keys = new Uint8Array(sampleCount);
    if (boxes.stss) {
      const n = view.getUint32(boxes.stss.data + 4);
      for (let i = 0; i < n; i++) {
        const index = view.getUint32(boxes.stss.data + 8 + i * 4) - 1;
        if (index >= 0 && index < sampleCount) keys[index] = 1;
      }
    } else {
      keys.fill(1);
    }

    return {
      width,
      height,
      codec,
      description,
      timescale,
      duration: dts / timescale,
      sampleCount,
      sizes,
      offsets,
      times,
      keys,
    };
  }

  async function parse(file) {
    const top = await listTopLevelBoxes(file);
    const moovBox = top.find((b) => b.type === 'moov');
    if (!moovBox) throw new Error(TCV.t('error.noMoov'));
    const bytes = await readRange(file, moovBox.start, moovBox.start + moovBox.size);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const traks = childBoxes(bytes, view, moovBox.headerSize, bytes.length).filter((b) => b.type === 'trak');
    for (const trak of traks) {
      const mdia = findChild(bytes, view, trak, 'mdia');
      if (!mdia) continue;
      const hdlr = findChild(bytes, view, mdia, 'hdlr');
      if (!hdlr || fourcc(bytes, hdlr.data + 8) !== 'vide') continue;
      const info = parseVideoTrack(bytes, view, mdia);
      if (info.sampleCount === 0) throw new Error(TCV.t('error.noFrames'));
      return info;
    }
    throw new Error(TCV.t('error.noVideoTrack'));
  }

  TCV.mp4 = { parse, readRange };
})();
