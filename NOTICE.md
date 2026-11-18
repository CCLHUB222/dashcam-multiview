# Notices

## Third-party code

None. Dashcam Multiview has no runtime dependencies: every script, style and icon in this
repository was written for this project and is covered by the [MIT License](LICENSE). It uses
only features built into the browser (WebCodecs, Canvas, File System Access).

## Tesla dashcam metadata format

`js/sei.js` decodes the vehicle data that Tesla embeds in dashcam MP4 files. The field numbers
and names follow the protobuf schema Tesla publishes in
[teslamotors/dashcam](https://github.com/teslamotors/dashcam) (`dashcam.proto`). No code or
files from that repository are included here; the decoder was written independently from the
published format so the app can read the files. That repository does not state a license.

## Map data (optional map background)

When the user turns on the map background, `js/basemap.js` downloads vector tiles from
[OpenFreeMap](https://openfreemap.org/) (no API key, commercial use allowed). The tiles follow the
[OpenMapTiles](https://openmaptiles.org/) schema and contain data from
[OpenStreetMap](https://www.openstreetmap.org/copyright), available under the
[Open Database License (ODbL)](https://opendatacommons.org/licenses/odbl/). The attribution
"© OpenMapTiles © OpenStreetMap" is drawn on the map in the preview and in every exported
video, as the providers require. The tile decoder and renderer were written for this project;
no OpenFreeMap or MapLibre code is included.

## Google Maps link

The "Open current position in Google Maps" button opens a regular `google.com/maps` URL in a
new browser tab. The app does not use any Google API, and nothing is sent unless you click it.

## Trademarks

Tesla is a trademark of Tesla, Inc. This project is not affiliated with, endorsed by or
sponsored by Tesla, Inc. The name is used only to describe the files the app can open.
