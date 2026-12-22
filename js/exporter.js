'use strict';
// Offline export: WebCodecs decode of each camera -> canvas composite + overlays -> H.264 encode -> MP4.
(function () {
  const TCV = window.TCV;
  const U = TCV.util;

  const READ_BATCH_BYTES = 8 * 1024 * 1024;
  const READ_BATCH_SAMPLES = 96;
  const MAX_DECODE_QUEUE = 8;
  // Decoded frames each camera keeps ready ahead of the frame being composited. Kept small:
  // hardware decoders have a fixed frame pool and stall when the app holds too many frames.
  const LOOKAHEAD_FRAMES = 4;
  const MAX_ENCODE_QUEUE = 8;
  // Encoded output is written in batches in the background; past the hard cap the loop waits.
  const WRITE_BATCH_BYTES = 4 * 1024 * 1024;
  const WRITE_BACKLOG_BYTES = 64 * 1024 * 1024;
  const STALE_FRAME_US = 1.5e6;
  const WAIT_TIMEOUT_MS = 15000;

  // Turns a silent stall into a visible error instead of an export that never finishes.
  function withTimeout(promise, message) {
    let timer = null;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), WAIT_TIMEOUT_MS);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function isSupported() {
    return typeof VideoEncoder !== 'undefined' && typeof VideoDecoder !== 'undefined' && typeof OffscreenCanvas !== 'undefined';
  }

  // Streams decoded frames of one camera across consecutive segments, in session time (microseconds).
  class FrameSource {
    constructor(session, cam) {
      this.session = session;
      this.cam = cam;
      this.queue = [];
      this.decoder = null;
      this.segmentIndex = -1;
      this.sampleIndex = 0;
      this.ended = false;
      this.error = null;
      this.waiters = [];
      this.readCache = null;
      this.nextRead = null;
      this.flushing = null;
      this.pumping = false;
    }

    start(time) {
      const segments = this.session.segments;
      let index = TCV.sessions.segmentIndexAt(this.session, time);
      while (index < segments.length && !segments[index].info[this.cam]) index++;
      if (index >= segments.length) {
        this.ended = true;
        return;
      }
      const segment = segments[index];
      const info = segment.info[this.cam];
      let sample = Math.max(0, U.floorIndex(info.times, Math.max(0, time - segment.offset)));
      while (sample > 0 && !info.keys[sample]) sample--;
      this.openSegment(index, sample);
    }

    openSegment(index, sample) {
      const info = this.session.segments[index].info[this.cam];
      if (!this.decoder) {
        this.decoder = new VideoDecoder({
          output: (frame) => {
            this.queue.push(frame);
            this.notify();
          },
          error: (err) => {
            this.error = err;
            this.notify();
          },
        });
        this.decoder.addEventListener('dequeue', () => this.notify());
      }
      this.decoder.configure({
        codec: info.codec,
        description: info.description,
        codedWidth: info.width,
        codedHeight: info.height,
      });
      this.segmentIndex = index;
      this.sampleIndex = sample;
    }

    notify() {
      const waiters = this.waiters;
      this.waiters = [];
      waiters.forEach((resolve) => resolve());
    }

    wait() {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(TCV.t('error.decodeTimeout', { cam: TCV.cameraLabel(this.cam) }))), WAIT_TIMEOUT_MS);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    // Samples of a single-track file are contiguous, so neighbours are batched into one read.
    planRead(file, info, i) {
      const start = info.offsets[i];
      let end = start + info.sizes[i];
      let j = i + 1;
      for (; j < info.sampleCount && j < i + READ_BATCH_SAMPLES && info.offsets[j] === end && end - start < READ_BATCH_BYTES; j++) {
        end += info.sizes[j];
      }
      const read = { file, start, end, nextIndex: j, bytes: null, promise: null };
      read.promise = TCV.mp4.readRange(file, start, end).then((bytes) => {
        read.bytes = bytes;
        return read;
      });
      // Errors surface when the read is awaited; a prefetch nobody uses must not warn.
      read.promise.catch(() => {});
      return read;
    }

    async readSample(file, info, i) {
      const offset = info.offsets[i];
      let cache = this.readCache;
      if (!(cache && cache.file === file && offset >= cache.start && offset + info.sizes[i] <= cache.end)) {
        const next = this.nextRead;
        cache = next && next.file === file && next.start === offset ? await next.promise : await this.planRead(file, info, i).promise;
        this.readCache = cache;
        // Read the following batch while this one is being decoded.
        this.nextRead = cache.nextIndex < info.sampleCount ? this.planRead(file, info, cache.nextIndex) : null;
      }
      return cache.bytes.subarray(offset - cache.start, offset - cache.start + info.sizes[i]);
    }

    async feedNext() {
      const segments = this.session.segments;
      const segment = segments[this.segmentIndex];
      const info = segment.info[this.cam];
      if (this.sampleIndex >= info.sampleCount) {
        // Never await flush directly: hardware decoders stall when their frame pool is full,
        // so frames must keep being consumed (and closed) while the flush drains.
        if (!this.flushing) {
          this.flushing = this.decoder.flush().then(
            () => {
              this.flushing = null;
              if (this.decoder.state === 'closed') return;
              let next = this.segmentIndex + 1;
              while (next < segments.length && !segments[next].info[this.cam]) next++;
              if (next >= segments.length) this.ended = true;
              else this.openSegment(next, 0);
              this.notify();
            },
            (err) => {
              this.error = err;
              this.notify();
            }
          );
        }
        await this.wait();
        return;
      }
      const i = this.sampleIndex++;
      const data = await this.readSample(segment.files[this.cam], info, i);
      this.decoder.decode(
        new EncodedVideoChunk({
          type: info.keys[i] ? 'key' : 'delta',
          timestamp: Math.round((segment.offset + info.times[i]) * 1e6),
          data,
        })
      );
    }

    // Keeps the decoder busy in the background (while the caller composites and encodes)
    // until LOOKAHEAD_FRAMES decoded frames are waiting. Only one pump runs at a time.
    pump() {
      if (this.pumping || this.ended || this.error) return;
      // Set before the body runs: the body may finish synchronously and clear the flag itself.
      this.pumping = true;
      (async () => {
        try {
          while (!this.ended && !this.error && this.decoder.state !== 'closed' && this.queue.length < LOOKAHEAD_FRAMES) {
            if (this.decoder.decodeQueueSize >= MAX_DECODE_QUEUE) await this.wait();
            else await this.feedNext();
          }
        } catch (err) {
          if (!this.error) this.error = err;
        } finally {
          this.pumping = false;
          this.notify();
        }
      })();
    }

    async frameAt(timeUs) {
      for (;;) {
        if (this.error) throw this.error;
        while (this.queue.length >= 2 && this.queue[1].timestamp <= timeUs) this.queue.shift().close();
        const last = this.queue[this.queue.length - 1];
        if ((last && last.timestamp > timeUs) || this.ended) break;
        this.pump();
        await this.wait();
      }
      this.pump();
      const frame = this.queue[0];
      if (!frame || frame.timestamp > timeUs + STALE_FRAME_US || timeUs - frame.timestamp > STALE_FRAME_US) return null;
      return frame;
    }

    close() {
      for (const frame of this.queue) frame.close();
      this.queue = [];
      if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
      this.notify();
    }
  }

  const CODEC_CANDIDATES = ['avc1.640034', 'avc1.640033', 'avc1.640032', 'avc1.64002a', 'avc1.640028', 'avc1.4d0034', 'avc1.4d0028'];

  // Prefers constant-quality (quantizer) encoding: average-bitrate mode makes quality pulse with
  // every keyframe. Falls back to variable bitrate when the encoder lacks quantizer support.
  // Returns { config, quantizer } where quantizer is null in bitrate mode, or null if unsupported.
  async function pickEncoderConfig(width, height, fps, bitrate, quantizer) {
    if (quantizer != null) {
      for (const codec of CODEC_CANDIDATES) {
        for (const hardwareAcceleration of ['prefer-hardware', 'no-preference']) {
          const config = { codec, width, height, framerate: fps, hardwareAcceleration, avc: { format: 'avc' }, latencyMode: 'quality', bitrateMode: 'quantizer' };
          try {
            const support = await VideoEncoder.isConfigSupported(config);
            if (support.supported) return { config: support.config, quantizer };
          } catch (err) {
            // try next candidate
          }
        }
      }
    }
    const config = await pickBitrateConfig(width, height, fps, bitrate);
    return config ? { config, quantizer: null } : null;
  }

  async function pickBitrateConfig(width, height, fps, bitrate) {
    for (const codec of CODEC_CANDIDATES) {
      for (const hardwareAcceleration of ['prefer-hardware', 'no-preference']) {
        const config = { codec, width, height, bitrate, framerate: fps, hardwareAcceleration, avc: { format: 'avc' }, latencyMode: 'quality', bitrateMode: 'variable' };
        try {
          const support = await VideoEncoder.isConfigSupported(config);
          if (support.supported) return support.config;
        } catch (err) {
          // try next candidate
        }
      }
    }
    return null;
  }

  async function run({ session, layout, width, height, fps, encoderConfig, quantizer = null, range, renderOptions, sink, signal, onProgress }) {
    const cams = TCV.layouts.camerasOf(layout).filter((cam) => session.cameras.includes(cam));
    const sources = new Map(cams.map((cam) => [cam, new FrameSource(session, cam)]));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { alpha: false });
    const muxer = new TCV.Mp4Muxer(sink, { width, height });
    let encoder = null;
    let encoderError = null;
    try {
      for (const source of sources.values()) source.start(range[0]);
      await muxer.start();
      encoder = new VideoEncoder({
        output: (chunk, metadata) => muxer.addChunk(chunk, metadata),
        error: (err) => {
          encoderError = err;
        },
      });
      encoder.configure(encoderConfig);

      const total = Math.max(1, Math.round((range[1] - range[0]) * fps));
      const keyInterval = Math.round(fps * 2);
      const options = { ...renderOptions, markMissing: true };
      const startedAt = performance.now();
      // Milliseconds spent per stage, logged at the end to show where an export is bound.
      const stats = { decodeWait: 0, render: 0, encodeWait: 0, writeWait: 0 };
      let writeError = null;
      const startWrite = () => {
        if (muxer.draining) return;
        muxer.drain().catch((err) => {
          writeError = err;
        });
      };
      for (let i = 0; i < total; i++) {
        if (signal.aborted) throw new DOMException(TCV.t('error.cancelled'), 'AbortError');
        if (encoderError) throw encoderError;
        if (writeError) throw writeError;
        const time = range[0] + i / fps;
        const timeUs = Math.round(time * 1e6);
        const frames = new Map();
        let mark = performance.now();
        await Promise.all([...sources].map(async ([cam, source]) => frames.set(cam, await source.frameAt(timeUs))));
        let now = performance.now();
        stats.decodeWait += now - mark;
        mark = now;
        TCV.renderer.render(
          ctx, width, height, layout,
          (cam) => {
            const frame = frames.get(cam);
            return frame ? { image: frame, width: frame.displayWidth, height: frame.displayHeight } : null;
          },
          options,
          TCV.sessions.frameInfo(session, time)
        );
        const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
        const encodeOptions = { keyFrame: i % keyInterval === 0 };
        if (quantizer != null) encodeOptions.avc = { quantizer };
        encoder.encode(frame, encodeOptions);
        frame.close();
        now = performance.now();
        stats.render += now - mark;
        mark = now;
        while (encoder.encodeQueueSize > MAX_ENCODE_QUEUE) {
          await withTimeout(new Promise((resolve) => encoder.addEventListener('dequeue', resolve, { once: true })), TCV.t('error.encoderStalled'));
        }
        now = performance.now();
        stats.encodeWait += now - mark;
        mark = now;
        if (muxer.pendingBytes >= WRITE_BATCH_BYTES) startWrite();
        // Back-pressure only when the disk falls far behind the encoder.
        while (muxer.pendingBytes >= WRITE_BACKLOG_BYTES && !writeError) {
          await muxer.drain().catch((err) => {
            writeError = err;
          });
        }
        stats.writeWait += performance.now() - mark;
        if (onProgress) onProgress(i + 1, total, performance.now() - startedAt);
      }
      await withTimeout(encoder.flush(), TCV.t('error.encoderStalled'));
      if (encoderError) throw encoderError;
      if (writeError) throw writeError;
      const result = await muxer.finish();
      const elapsed = performance.now() - startedAt;
      const round = (ms) => Math.round(ms);
      console.info(
        `[export] ${total} frames in ${round(elapsed)} ms (${((total * 1000) / elapsed).toFixed(1)} fps); ` +
          `decode wait ${round(stats.decodeWait)} ms, render ${round(stats.render)} ms, encode wait ${round(stats.encodeWait)} ms, write wait ${round(stats.writeWait)} ms`
      );
      return result;
    } catch (err) {
      await sink.abort();
      throw err;
    } finally {
      for (const source of sources.values()) source.close();
      if (encoder && encoder.state !== 'closed') encoder.close();
    }
  }

  TCV.exporter = { isSupported, pickEncoderConfig, run };
})();
