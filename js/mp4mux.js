'use strict';
// Minimal single-track H.264 MP4 muxer with streaming sinks (file or memory).
(function () {
  const TCV = window.TCV;

  function u8(value) {
    return Uint8Array.of(value & 0xff);
  }

  function u16(value) {
    const bytes = new Uint8Array(2);
    new DataView(bytes.buffer).setUint16(0, value & 0xffff);
    return bytes;
  }

  function u32(value) {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value >>> 0);
    return bytes;
  }

  function u64(value) {
    const bytes = new Uint8Array(8);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, Math.floor(value / 2 ** 32));
    view.setUint32(4, value >>> 0);
    return bytes;
  }

  function ascii(text) {
    return Uint8Array.from(text, (c) => c.charCodeAt(0));
  }

  function u32Array(values) {
    const bytes = new Uint8Array(values.length * 4);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => view.setUint32(i * 4, v >>> 0));
    return bytes;
  }

  function u64Array(values) {
    const bytes = new Uint8Array(values.length * 8);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i) => {
      view.setUint32(i * 8, Math.floor(v / 2 ** 32));
      view.setUint32(i * 8 + 4, v >>> 0);
    });
    return bytes;
  }

  function concat(parts) {
    const flat = parts.flat(Infinity);
    const total = flat.reduce((sum, p) => sum + p.length, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const part of flat) {
      out.set(part, pos);
      pos += part.length;
    }
    return out;
  }

  function box(type, ...parts) {
    const body = concat(parts);
    return concat([u32(body.length + 8), ascii(type), body]);
  }

  function fullBox(type, version, flags, ...parts) {
    return box(type, u8(version), u8(flags >> 16), u8(flags >> 8), u8(flags), ...parts);
  }

  const MATRIX = u32Array([0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000]);

  class MemorySink {
    constructor() {
      this.parts = [];
    }
    async write(bytes) {
      this.parts.push(bytes);
    }
    async patch(position, bytes) {
      let offset = 0;
      for (const part of this.parts) {
        if (position >= offset && position + bytes.length <= offset + part.length) {
          part.set(bytes, position - offset);
          return;
        }
        offset += part.length;
      }
      throw new Error('patch out of range');
    }
    async close() {
      return new Blob(this.parts, { type: 'video/mp4' });
    }
    async abort() {
      this.parts = [];
    }
  }

  class FileSink {
    constructor(writable) {
      this.writable = writable;
      this.position = 0;
    }
    async write(bytes) {
      await this.writable.write({ type: 'write', position: this.position, data: bytes });
      this.position += bytes.length;
    }
    async patch(position, bytes) {
      await this.writable.write({ type: 'write', position, data: bytes });
    }
    async close() {
      await this.writable.close();
      return null;
    }
    async abort() {
      try {
        await this.writable.abort();
      } catch (err) {
        // already closed
      }
    }
  }

  class Mp4Muxer {
    constructor(sink, { width, height, timescale = 90000 }) {
      this.sink = sink;
      this.width = width;
      this.height = height;
      this.timescale = timescale;
      this.description = null;
      this.pending = [];
      this.pendingBytes = 0;
      this.draining = null;
      this.samples = [];
      this.position = 0;
      this.mdatStart = 0;
    }

    async start() {
      const ftyp = box('ftyp', ascii('isom'), u32(0x200), ascii('isom'), ascii('iso2'), ascii('avc1'), ascii('mp41'));
      this.mdatStart = ftyp.length;
      // 64-bit mdat header; the size is patched in finish() once all samples are written.
      const mdatHeader = concat([u32(1), ascii('mdat'), u64(0)]);
      await this.sink.write(ftyp);
      await this.sink.write(mdatHeader);
      this.position = ftyp.length + mdatHeader.length;
    }

    addChunk(chunk, metadata) {
      if (!this.description && metadata && metadata.decoderConfig && metadata.decoderConfig.description) {
        const desc = metadata.decoderConfig.description;
        this.description = desc instanceof ArrayBuffer ? new Uint8Array(desc.slice(0)) : new Uint8Array(desc.buffer.slice(desc.byteOffset, desc.byteOffset + desc.byteLength));
      }
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      this.pending.push({ data, timestamp: chunk.timestamp, duration: chunk.duration || 0, key: chunk.type === 'key' });
      this.pendingBytes += data.length;
    }

    // Writes pending samples as one batch; concurrent calls share the write in flight,
    // so the exporter can start a drain without awaiting it.
    drain() {
      if (!this.draining) {
        this.draining = this.writePending().finally(() => {
          this.draining = null;
        });
      }
      return this.draining;
    }

    async writePending() {
      while (this.pending.length) {
        const batch = this.pending;
        this.pending = [];
        this.pendingBytes = 0;
        for (const sample of batch) {
          this.samples.push({ offset: this.position, size: sample.data.length, timestamp: sample.timestamp, duration: sample.duration, key: sample.key });
          this.position += sample.data.length;
        }
        // One large write is much cheaper than one per frame on a FileSystemWritableFileStream.
        await this.sink.write(batch.length === 1 ? batch[0].data : concat(batch.map((sample) => sample.data)));
      }
    }

    buildMoov() {
      if (!this.description) throw new Error(TCV.t('error.noAvcC'));
      const ts = this.timescale;
      const samples = this.samples;
      const n = samples.length;
      const ticks = samples.map((s) => Math.round((s.timestamp * ts) / 1e6));
      const durations = samples.map((s, i) => (i + 1 < n ? ticks[i + 1] - ticks[i] : Math.max(1, Math.round((s.duration * ts) / 1e6))));
      const totalTicks = durations.reduce((a, b) => a + b, 0);
      const durationMs = Math.round((totalTicks / ts) * 1000);

      const sttsEntries = [];
      for (const d of durations) {
        const last = sttsEntries[sttsEntries.length - 1];
        if (last && last[1] === d) last[0]++;
        else sttsEntries.push([1, d]);
      }
      const keyIndices = [];
      samples.forEach((s, i) => {
        if (s.key) keyIndices.push(i + 1);
      });

      const avc1 = box(
        'avc1',
        new Uint8Array(6), u16(1),
        u16(0), u16(0), u32Array([0, 0, 0]),
        u16(this.width), u16(this.height),
        u32(0x00480000), u32(0x00480000), u32(0), u16(1),
        new Uint8Array(32), u16(0x0018), u16(0xffff),
        box('avcC', this.description)
      );
      const stbl = box(
        'stbl',
        fullBox('stsd', 0, 0, u32(1), avc1),
        fullBox('stts', 0, 0, u32(sttsEntries.length), u32Array(sttsEntries.flat())),
        fullBox('stss', 0, 0, u32(keyIndices.length), u32Array(keyIndices)),
        fullBox('stsc', 0, 0, u32(1), u32Array([1, 1, 1])),
        fullBox('stsz', 0, 0, u32(0), u32(n), u32Array(samples.map((s) => s.size))),
        fullBox('co64', 0, 0, u32(n), u64Array(samples.map((s) => s.offset)))
      );
      const minf = box(
        'minf',
        fullBox('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0)),
        box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1))),
        stbl
      );
      const mdia = box(
        'mdia',
        fullBox('mdhd', 0, 0, u32(0), u32(0), u32(ts), u32(totalTicks), u16(0x55c4), u16(0)),
        fullBox('hdlr', 0, 0, u32(0), ascii('vide'), u32Array([0, 0, 0]), ascii('VideoHandler\0')),
        minf
      );
      const trak = box(
        'trak',
        fullBox('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(durationMs), u32Array([0, 0]), u16(0), u16(0), u16(0), u16(0), MATRIX, u32(this.width * 65536), u32(this.height * 65536)),
        mdia
      );
      const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(durationMs), u32(0x00010000), u16(0x0100), u16(0), u32Array([0, 0]), MATRIX, u32Array([0, 0, 0, 0, 0, 0]), u32(2));
      return box('moov', mvhd, trak);
    }

    async finish() {
      while (this.pending.length || this.draining) await this.drain();
      const mdatSize = this.position - this.mdatStart;
      await this.sink.write(this.buildMoov());
      await this.sink.patch(this.mdatStart + 8, u64(mdatSize));
      return this.sink.close();
    }
  }

  TCV.Mp4Muxer = Mp4Muxer;
  TCV.MemorySink = MemorySink;
  TCV.FileSink = FileSink;
})();
