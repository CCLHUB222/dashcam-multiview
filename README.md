# Dashcam Multiview

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**English** | [繁體中文](README.zh-TW.md)

An offline, in-browser viewer and exporter for Tesla dashcam footage. It plays every camera in
sync, overlays the real recording time and the vehicle data Tesla embeds in each clip (speed,
gear, steering, turn signals, brake, accelerator, Autopilot state, GPS track), and exports the
combined view as a single MP4.

Nothing is installed and nothing is uploaded: open `index.html` in Chrome or Edge and all
decoding, compositing and encoding happens on your own computer.

## Why this project exists

Tesla dashcam videos have **no timestamp burned into the picture**. The recording time only
lives in the file names, so once a clip is trimmed, shared or played on its own, there is no way
to tell from the video when something happened. Dashcam Multiview stamps the real recording time
(and, when available, speed and other driving data) onto the video, and combines all the cameras
into one shareable file.

<!-- Screenshot: add docs/screenshot.png and uncomment the line below. Use footage without personal locations. -->
<!-- ![Dashcam Multiview screenshot](docs/screenshot.png) -->

## Features

- **Synchronised multi-camera playback** for up to six cameras (front, rear, left/right
  repeaters, left/right pillars), with smooth seeking across one-minute files.
- **Four layouts**: single camera, picture-in-picture, grid and car layout (cameras placed
  where they sit on the car). Camera cells and overlay cards can be dragged and resized.
- **Choose which cameras to load.** Cameras that are switched off are not decoded at all.
- **Overlays**: recording date and time with GPS coordinates, a driving HUD and a GPS track
  map. Overlays appear in the preview and in the exported video.
- **Optional map background** for the GPS track, drawn from free
  [OpenFreeMap](https://openfreemap.org/) vector tiles (OpenStreetMap data). It is off by
  default because it needs the internet.
- **MP4 export** with hardware H.264 encoding (WebCodecs), constant-quality presets, a custom
  range and resolution, and streaming straight to disk for long clips.
- **English and Traditional Chinese** interface, chosen from the browser language and
  switchable in the sidebar.
- **Offline by default.** No servers, no tracking, no third-party libraries.

## Requirements

- A recent **Google Chrome** or **Microsoft Edge** on desktop (WebCodecs is required for export).
- Tesla dashcam files named like `2026-01-31_12-00-00-front.mp4`, as found in the
  `TeslaCam/SavedClips`, `SentryClips` or `RecentClips` folders of the USB drive.
- Vehicle data is only present in clips recorded by firmware **2025.44.25 or later on HW3 or
  newer**, and may be missing while parked. Without it, only the time overlay is shown.

## Getting started

1. Download or clone this repository.

   ```bash
   git clone https://github.com/CCLHUB222/dashcam-multiview.git
   ```

2. Open `index.html` in Chrome or Edge (double-clicking the file works; no web server needed).
3. Click **Choose folder** (or **Import folder** at the top) and pick a clip folder from the
   USB drive, or click **Choose files** to pick individual videos.

## Usage

1. Pick a **main camera** and a **layout** in the right sidebar. The main camera can only be
   changed there or with the number keys, so dragging in the preview never changes it by accident.
2. Use **Cameras shown** to switch off cameras you don't need.
3. Drag overlays and camera cells in the preview to arrange them; drag the blue handle at the
   bottom-right corner to resize. **Reset positions and sizes** restores the defaults.
4. Set a **start** and **end** time on the timeline (or press `I` / `O`), then click
   **Export video**.

### Keyboard shortcuts

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `←` / `→` | Back / forward 5 s (hold `Shift` for 1 s) |
| `,` / `.` | Previous / next frame |
| `I` / `O` | Set start / end time |
| `1`–`6` | Main camera: front, rear, left repeater, right repeater, left pillar, right pillar |

### Export

- H.264 is encoded with the browser's WebCodecs, usually faster than real time.
- Constant-quality encoding keeps every frame at the same quality. At 1920 px wide and 30 fps,
  one minute is roughly 50–100 MB on **Standard**, 90–180 MB on **High** and 30–55 MB on
  **Compact**, depending on how busy the scene is.
- When the browser supports the save dialog, the video is written to disk while it is encoded,
  so long exports do not fill up memory.

## Privacy

- Videos are read directly from your disk by the browser and never leave your computer.
- By default the app makes no network requests. Two optional features go online, and only
  when you turn them on:
  - **Map background** downloads map tiles from OpenFreeMap, so their server can tell roughly
    where the clip was recorded. If it is offline, only the track is drawn.
  - **Open current position in Google Maps** opens Google Maps in a new tab when you click it.
- Settings (layout, overlays, language) are stored in the browser's local storage only.
- Dashcam footage contains locations and other personal data. The included `.gitignore`
  keeps video files and Tesla event files out of git; double-check before sharing exports.

## Project structure

```
index.html        Main page
css/style.css     Dark theme styles
js/util.js        Shared helpers and camera list
js/i18n.js        English / Traditional Chinese strings
js/mp4.js         MP4 parsing (sample tables)
js/sei.js         Tesla SEI vehicle-data decoding (protobuf)
js/sessions.js    Import, clip grouping, time and data lookups
js/layouts.js     Layouts
js/basemap.js     Optional map background (OpenFreeMap vector tiles, own decoder and renderer)
js/overlay.js     Time / HUD / GPS track overlays
js/renderer.js    Compositing for preview and export
js/player.js      Synchronised multi-camera playback
js/timeline.js    Timeline
js/mp4mux.js      MP4 muxing
js/exporter.js    Decode, composite and encode for export
```

The app uses plain JavaScript in classic `<script>` tags (no build step, no ES modules) so that
it runs straight from `file://`.

## Built with Claude

This project was designed and written with [Claude Code](https://claude.com/claude-code), Anthropic's
AI coding assistant, working from the maintainer's requirements and feedback.

## Contributing

Issues and pull requests are welcome. Please keep the app dependency-free and offline, and
never attach real dashcam footage or event files to issues.

## License

[MIT](LICENSE). See [NOTICE.md](NOTICE.md) for notes about the Tesla data format and trademarks.

## Disclaimer

This is an independent project. It is not affiliated with, endorsed by or sponsored by
Tesla, Inc. Tesla is a trademark of Tesla, Inc. The vehicle data shown is decoded from the files
as recorded and is provided without any warranty of accuracy.
