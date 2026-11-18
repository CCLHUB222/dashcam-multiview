'use strict';
// Tesla dashcam SEI metadata (teslamotors/dashcam dashcam.proto) extraction.
(function () {
  const TCV = window.TCV;

  const FIELD_NAMES = {
    1: 'version',
    2: 'gear',
    3: 'frameSeq',
    4: 'speed',
    5: 'accelerator',
    6: 'steering',
    7: 'blinkerLeft',
    8: 'blinkerRight',
    9: 'brake',
    10: 'autopilot',
    11: 'lat',
    12: 'lon',
    13: 'heading',
    14: 'accelX',
    15: 'accelY',
    16: 'accelZ',
  };
  const BOOL_FIELDS = new Set([7, 8, 9]);
  const CHUNK_BYTES = 8 * 1024 * 1024;
  // SEI sits before the slice data, so only the head of each sample is needed.
  const SAMPLE_HEAD_BYTES = 4096;

  function readVarint(bytes, pos) {
    let result = 0;
    let multiplier = 1;
    let byte;
    do {
      if (pos >= bytes.length) throw new RangeError('varint overflow');
      byte = bytes[pos++];
      result += (byte & 0x7f) * multiplier;
      multiplier *= 128;
    } while (byte & 0x80);
    return [result, pos];
  }

  function decodeMetadata(bytes) {
    const record = {
      version: 0, gear: 0, frameSeq: 0, speed: 0, accelerator: 0, steering: 0,
      blinkerLeft: false, blinkerRight: false, brake: false, autopilot: 0,
      lat: 0, lon: 0, heading: 0, accelX: 0, accelY: 0, accelZ: 0,
    };
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 0;
    while (pos < bytes.length) {
      let key;
      [key, pos] = readVarint(bytes, pos);
      const field = Math.floor(key / 8);
      const wireType = key & 7;
      let value;
      if (wireType === 0) {
        [value, pos] = readVarint(bytes, pos);
      } else if (wireType === 1) {
        if (pos + 8 > bytes.length) break;
        value = view.getFloat64(pos, true);
        pos += 8;
      } else if (wireType === 5) {
        if (pos + 4 > bytes.length) break;
        value = view.getFloat32(pos, true);
        pos += 4;
      } else if (wireType === 2) {
        let length;
        [length, pos] = readVarint(bytes, pos);
        pos += length;
        continue;
      } else {
        break;
      }
      const name = FIELD_NAMES[field];
      if (name) record[name] = BOOL_FIELDS.has(field) ? value !== 0 : value;
    }
    return record;
  }

  function stripEmulationPrevention(bytes) {
    const out = new Uint8Array(bytes.length);
    let length = 0;
    let zeros = 0;
    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i];
      if (zeros >= 2 && byte === 0x03) {
        zeros = 0;
        continue;
      }
      out[length++] = byte;
      zeros = byte === 0 ? zeros + 1 : 0;
    }
    return out.subarray(0, length);
  }

  // Tesla payload: NAL header, payload type 5, size, then 0x42... 0x69 marker, protobuf, trailing byte.
  function extractPayload(nal) {
    let i = 3;
    while (i < nal.length && nal[i] === 0x42) i++;
    if (i >= nal.length - 1 || nal[i] !== 0x69) return null;
    return stripEmulationPrevention(nal.subarray(i + 1, nal.length - 1));
  }

  function parseSampleHead(buffer, view, start, length) {
    let pos = start;
    const end = start + length;
    while (pos + 5 <= end) {
      const nalLength = view.getUint32(pos);
      const nalStart = pos + 4;
      if (nalLength < 2 || nalStart + nalLength > buffer.length) return null;
      const nalType = buffer[nalStart] & 0x1f;
      if (nalType === 6 && buffer[nalStart + 1] === 5) {
        const payload = extractPayload(buffer.subarray(nalStart, nalStart + nalLength));
        if (payload) {
          try {
            return decodeMetadata(payload);
          } catch (err) {
            return null;
          }
        }
      } else if (nalType >= 1 && nalType <= 5) {
        return null; // reached slice data without metadata
      }
      pos = nalStart + nalLength;
    }
    return null;
  }

  // Returns records with `t` = sample presentation time (seconds) inside the file.
  async function extract(file, info) {
    const records = [];
    let i = 0;
    while (i < info.sampleCount) {
      const start = info.offsets[i];
      const end = Math.min(file.size, start + Math.max(CHUNK_BYTES, SAMPLE_HEAD_BYTES));
      const buffer = await TCV.mp4.readRange(file, start, end);
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const before = i;
      while (i < info.sampleCount) {
        const offset = info.offsets[i];
        const head = Math.min(info.sizes[i], SAMPLE_HEAD_BYTES);
        if (offset < start || offset + head > end) break;
        const record = parseSampleHead(buffer, view, offset - start, Math.min(info.sizes[i], end - offset));
        if (record) {
          record.t = info.times[i];
          records.push(record);
        }
        i++;
      }
      if (i === before) i++; // truncated or out-of-order sample: skip to guarantee progress
    }
    return records;
  }

  TCV.sei = { extract, decodeMetadata };
})();
