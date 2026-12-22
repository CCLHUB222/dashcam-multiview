'use strict';
// File collection, grouping TeslaCam clips into continuous sessions, and per-time lookups.
(function () {
  const TCV = window.TCV;
  const U = TCV.util;

  const CLIP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})-(front|back|left_repeater|right_repeater|left_pillar|right_pillar)\.mp4$/i;
  // Recent clips are written in ~60 s files; a larger jump between file start times is a new drive.
  const MAX_SEGMENT_GAP_MS = 75 * 1000;
  // Telemetry older than this is treated as missing rather than held.
  const MAX_TELEMETRY_GAP_S = 1.0;
  const TRACK_INTERVAL_S = 0.5;
  const PARSE_CONCURRENCY = 12;
  // Segments whose telemetry is read ahead of the one being merged.
  const TELEMETRY_READ_AHEAD = 2;

  let sessionCounter = 0;

  function collectFromFileList(fileList) {
    return Array.from(fileList).map((file) => ({ file, path: file.webkitRelativePath || file.name }));
  }

  // Returned as an id; the UI translates it with the "kind." strings.
  function folderKind(dir) {
    if (/SavedClips/i.test(dir)) return 'saved';
    if (/SentryClips/i.test(dir)) return 'sentry';
    if (/RecentClips/i.test(dir)) return 'recent';
    return 'clip';
  }

  function makeSession(folder, segments, event, thumbUrl) {
    const cameras = TCV.CAMERA_IDS.filter((cam) => segments.some((seg) => seg.files[cam]));
    return {
      id: `s${++sessionCounter}`,
      key: `${folder.dir}|${segments[0].key}`,
      dir: folder.dir,
      // Empty for files picked individually; the UI shows a translated "root" label instead.
      folderName: folder.dir.split('/').pop() || '',
      kind: folderKind(folder.dir),
      start: segments[0].start,
      segments,
      cameras,
      event,
      // Raw Tesla reason id; the UI translates known ones with the "reason." strings.
      eventReason: event && event.reason ? event.reason : null,
      thumbUrl,
      duration: segments.length * 60,
      prepared: false,
      telemetry: null,
      warnings: [],
    };
  }

  async function build(entries) {
    const folders = new Map();
    let ignored = 0;
    for (const { file, path } of entries) {
      const parts = path.split('/');
      const name = parts.pop();
      const dir = parts.join('/');
      if (!folders.has(dir)) folders.set(dir, { dir, clips: new Map(), eventFile: null, thumbFile: null });
      const folder = folders.get(dir);
      const match = name.match(CLIP_PATTERN);
      if (match) {
        const key = match.slice(1, 7).join('-');
        let segment = folder.clips.get(key);
        if (!segment) {
          const [y, mo, d, h, mi, s] = match.slice(1, 7).map(Number);
          // Filenames carry the car's local wall-clock time; keep it as local time.
          segment = { key, start: new Date(y, mo - 1, d, h, mi, s), files: {} };
          folder.clips.set(key, segment);
        }
        segment.files[match[7].toLowerCase()] = file;
      } else if (name.toLowerCase() === 'event.json') {
        folder.eventFile = file;
      } else if (name.toLowerCase() === 'thumb.png') {
        folder.thumbFile = file;
      } else if (!name.startsWith('.')) {
        ignored++;
      }
    }

    const sessions = [];
    for (const folder of folders.values()) {
      if (!folder.clips.size) continue;
      const segments = [...folder.clips.values()].sort((a, b) => a.start - b.start);
      let event = null;
      if (folder.eventFile) {
        try {
          event = JSON.parse(await folder.eventFile.text());
        } catch (err) {
          event = null;
        }
      }
      const thumbUrl = folder.thumbFile ? URL.createObjectURL(folder.thumbFile) : null;
      let group = [];
      for (const segment of segments) {
        const previous = group[group.length - 1];
        if (previous && segment.start - previous.start > MAX_SEGMENT_GAP_MS) {
          sessions.push(makeSession(folder, group, event, thumbUrl));
          group = [];
        }
        group.push(segment);
      }
      if (group.length) sessions.push(makeSession(folder, group, event, thumbUrl));
    }
    sessions.sort((a, b) => b.start - a.start);
    return { sessions, ignored };
  }

  // Runs worker(item) for every item with at most `limit` in flight.
  async function forEachLimited(items, limit, worker) {
    let next = 0;
    const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await worker(items[next++]);
    });
    await Promise.all(lanes);
  }

  async function prepare(session) {
    // Parse every file of every segment concurrently: each parse is a few small reads,
    // so latency (USB, network drives) dominates and overlapping them is what helps.
    const jobs = [];
    for (const segment of session.segments) {
      segment.info = {};
      for (const [cam, file] of Object.entries(segment.files)) jobs.push({ segment, cam, file });
    }
    await forEachLimited(jobs, PARSE_CONCURRENCY, async ({ segment, cam, file }) => {
      try {
        segment.info[cam] = await TCV.mp4.parse(file);
      } catch (err) {
        session.warnings.push(`${file.name}: ${err.message}`);
      }
    });
    for (const segment of session.segments) {
      const reference = segment.info.front || Object.values(segment.info)[0];
      segment.duration = reference ? reference.duration : 0;
    }
    session.segments = session.segments.filter((segment) => segment.duration > 0);
    let offset = 0;
    for (const segment of session.segments) {
      segment.offset = offset;
      offset += segment.duration;
    }
    session.duration = offset;
    session.cameras = TCV.CAMERA_IDS.filter((cam) => session.segments.some((seg) => seg.info[cam]));
    session.prepared = true;
  }

  function segmentIndexAt(session, time) {
    const segments = session.segments;
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segments[mid].offset <= time) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  // Appends records in time order; the telemetry object grows in place while segments load,
  // so each segment costs only its own records instead of rebuilding everything so far.
  function appendTelemetry(telemetry, found) {
    for (const record of found) {
      telemetry.records.push(record);
      telemetry.times.push(record.t);
      if (record.speed > telemetry.maxSpeed) telemetry.maxSpeed = record.speed;
      const hasFix = (record.lat !== 0 || record.lon !== 0) && Math.abs(record.lat) <= 90 && Math.abs(record.lon) <= 180;
      if (hasFix && record.t - telemetry.lastTrackTime >= TRACK_INTERVAL_S) {
        telemetry.track.push({ t: record.t, lat: record.lat, lon: record.lon });
        telemetry.lastTrackTime = record.t;
      }
    }
  }

  // Parses SEI from the smallest camera file of each segment (all cameras carry the same metadata).
  // The next segments are read while the current one is merged, keeping the disk busy.
  async function loadTelemetry(session, onUpdate, isCancelled) {
    const telemetry = { records: [], times: [], track: [], maxSpeed: 0, lastTrackTime: -Infinity };
    const segments = session.segments;
    const reads = new Array(segments.length);
    const startRead = (s) => {
      if (s >= segments.length || reads[s]) return;
      const segment = segments[s];
      const cams = Object.keys(segment.info).sort((a, b) => segment.files[a].size - segment.files[b].size);
      reads[s] = cams.length ? TCV.sei.extract(segment.files[cams[0]], segment.info[cams[0]]) : Promise.resolve(null);
      // A cancelled load leaves read-ahead promises unobserved; their errors must not warn.
      reads[s].catch(() => {});
    };
    for (let s = 0; s < segments.length; s++) {
      for (let k = s; k <= s + TELEMETRY_READ_AHEAD; k++) startRead(k);
      const found = await reads[s];
      reads[s] = null;
      if (isCancelled()) return;
      if (!found) continue;
      for (const record of found) record.t += segments[s].offset;
      appendTelemetry(telemetry, found);
      session.telemetry = telemetry;
      onUpdate(s + 1, segments.length);
    }
  }

  function telemetryAt(session, time) {
    const telemetry = session.telemetry;
    if (!telemetry || !telemetry.records.length) return null;
    const index = U.floorIndex(telemetry.times, time);
    if (index < 0) return time > telemetry.times[0] - MAX_TELEMETRY_GAP_S ? telemetry.records[0] : null;
    return time - telemetry.times[index] <= MAX_TELEMETRY_GAP_S ? telemetry.records[index] : null;
  }

  function realTimeAt(session, time) {
    const segment = session.segments[segmentIndexAt(session, time)];
    return U.addSeconds(segment.start, time - segment.offset);
  }

  function frameInfo(session, time) {
    return {
      time,
      realTime: realTimeAt(session, time),
      telemetry: telemetryAt(session, time),
      track: session.telemetry ? session.telemetry.track : null,
    };
  }

  TCV.sessions = {
    collectFromFileList,
    build,
    prepare,
    loadTelemetry,
    segmentIndexAt,
    telemetryAt,
    realTimeAt,
    frameInfo,
  };
})();
