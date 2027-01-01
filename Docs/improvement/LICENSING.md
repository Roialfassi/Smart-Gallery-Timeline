# What the installer contains, and under which terms

1 January 2027, for 0.2.0-rc.6. This is an inventory and a reading of the terms by someone who isn't a
lawyer. **It doesn't say that distributing the app is compliant: the open questions below are not settled.**
Every npm package with version and licence is in `RELEASE.json` next to the installer (`packages`).

## Programs and libraries in the installer

| Part | Version | Licence | Comes from | How it is used | Notice in the app | Source |
|---|---|---|---|---|---|---|
| **FFmpeg** (`ffmpeg.exe`) | 6.1.1 essentials, gyan.dev | **GPL 3 or later**; includes x264, x265, Xvid (GPL) among 31 libraries built in | `ffmpeg-static` 5.3.0, which downloads it | Separate program, started for videos, unchanged | Licences page; GPL text beside it | **Open, see A** |
| Electron | 43.3.0 | MIT; Chromium and its parts have their own | npm | The program itself | `LICENSE.electron.txt`, `LICENSES.chromium.html` | Public |
| Electron's `ffmpeg.dll` | With Electron | LGPL 2.1 | Electron | Separate library; can play H.264 and AAC | In the Chromium page | Through Electron |
| sharp | 0.35.3 | Apache 2.0 | npm | Pictures | Licence in its folder | Public |
| libvips and 30 libraries in it | 8.18.3 | LGPL 3 (libvips, glib, pango, librsvg, libheif, libexif, fribidi, proxy-libintl), MPL (cairo), BSD, MIT and similar | `@img/sharp-win32-x64` | Separate DLL that can be replaced | Named, with a link to the makers' list | github.com/lovell/sharp-libvips |
| heic-decode, libheif-js | 2.1.0, 1.23.5 | ISC, LGPL 3 | npm | HEIC photos; a replaceable file | Yes; the ISC text was missing and is added | github.com/catdad-experiments/libheif-js |
| better-sqlite3 with SQLite | 12.11.1 | MIT; public domain | npm, compiled here for Electron | Catalog | Yes | Public |
| express, exifr, piexifjs and what they need | See `RELEASE.json` | MIT, ISC, BSD, Apache 2.0 | npm | Server, photo data | Licence files in their folders; two packages without one are now on the Licences page | Public |
| Leaflet, markercluster | 1.9.4 | BSD 2, MIT | In `public/vendor` | Maps; markercluster isn't used any more | Full text | Public |
| Setup program (NSIS) | See `RELEASE.json` | zlib and similar | electron-builder's copy | Installs the app | None needed by those terms | nsis.sourceforge.io |

121 npm packages are in the installer. Besides FFmpeg, none is under the GPL.

## Data and pictures in the installer

| Part | Licence | Notice | Remark |
|---|---|---|---|
| City names, GeoNames `cities15000` | CC BY 4.0, confirmed in GeoNames' readme | Yes, with the change that was made | |
| Country outlines `data/countries.json` | Said to be Natural Earth, which is public domain | Yes | **Open, see E** |
| Flags, Twemoji as a font | Graphics CC BY 4.0, code MIT | Yes | |
| Word table `concepts-tinyclip-8m-1.bin` | Worked out with TinyCLIP (MIT) | Yes, added | |
| 46 demo photos | CC0 (36) or public domain (10) according to Wikimedia Commons | Source of each in `assets/demo/photos.json` | **Open, see D** |

## Downloaded only when the user asks

| Part | Version | Licence | From |
|---|---|---|---|
| TinyCLIP ViT-8M/16 Text-3M, ONNX | Fixed revision `9463a9c` | MIT, stated on both model pages. The maker's repository was archived on 5 October 2026 | huggingface.co |
| ONNX Runtime Web | 1.31.1 | MIT | cdn.jsdelivr.net |
| Esri street pictures | Live service | Esri's terms | server.arcgisonline.com, **see B** |

The training photos of TinyCLIP (YFCC15M) have licences of their own. The model's licence says nothing about them.

## Open questions, for the owner

**A. FFmpeg's source.** GPL 3, section 6(d), allows the source to be on somebody else's server, with *"clear
directions next to the object code"*, but *"you remain obligated to ensure that it is available for as long as
needed"*. The app links to FFmpeg's own source at the exact revision. It has **no** source for x264, x265 and
the other libraries built into this file, nor the build scripts, and gyan.dev no longer lists version 6.1.1. FFmpeg's own
checklist, written for its LGPL version, asks to host the source beside the program. So the present links are probably not enough.

**B. Esri.** The app loads the older *World Street Map* pictures without an account. Esri's page for its Leaflet
package says content needs *"an API key or an ArcGIS identity"* and that attribution is required. Search results
describe the older service as no longer updated, with a move asked for by April 2022. Esri's
full terms could not be read from here. Treat the present use as **not cleared**.

**C. H.264 patents.** Videos are encoded with x264. FFmpeg's legal page doesn't answer patent questions and says of
commercial use *"You might have a problem here"*. A copyright licence for x264 gives no patent licence.

**D. Demo photos.** Commons gives no guarantee, and names other rights: trademarks, personality rights and
buildings. For France and Italy it says pictures of protected buildings and art are not covered. The Eiffel Tower by day, Versailles and St
Peter's are old works, but Italian heritage rules can apply apart from copyright. One picture shows the Coca-Cola London Eye,
and people can be seen in some. The dates and cameras in them are invented, which the app says.

**E. Country outlines.** The script that made them says the input was derived from Natural Earth but doesn't
name the file or where it came from. Small countries were drawn by hand.

**G. The logo**, now also the program's icon, resembles Google Photos' in shape and uses the same four colours. That can be a
trademark question once the app is public.

**F. The app itself has no licence.** Until you choose one, nobody else has a right to copy or change it.

## Ways out

| Question | Choices | Cost |
|---|---|---|
| A | 1. Put the complete source of this FFmpeg build beside every installer | Collecting some 30 sources and the build recipe; a few hundred MB |
| | 2. Use an LGPL build of FFmpeg with Windows' own H.264 encoder | Changes in the video code, new checks of quality and on several computers; also eases C |
| | 3. Leave FFmpeg out and let the user add it; the app already looks for one on the computer | No code, but videos don't work at once |
| | 4. Download FFmpeg from its maker on first use, as the search model is | Small; you then don't distribute it yourself, which a lawyer should confirm |
| B | 1. Leave streets out for the beta; countries work without internet | One switch |
| | 2. Esri with an account and key | A key in a desktop app can be read by anyone |
| | 3. Another provider whose terms allow desktop apps | New privacy text |
| C | Choice A2, or legal advice before selling anything | |
| D | Keep only landscapes and unprotected places, or your own photos | An hour; the demo changes |
| E | Make the outlines again from a named Natural Earth file | Small; place names must be checked again |

For handing the installer to a few people you know, A applies as well: the GPL doesn't distinguish by number.
The simplest honest step for that is A1 or A3, or offering the source in writing if you can really supply it.

## Read on 30 December 2026

[FFmpeg legal](https://ffmpeg.org/legal.html), [gyan.dev builds](https://www.gyan.dev/ffmpeg/builds/),
[ffmpeg-static](https://github.com/eugeneware/ffmpeg-static), GPL 3 (the copy beside `ffmpeg.exe`),
[esri-leaflet](https://github.com/Esri/esri-leaflet) and its [terms](https://developers.arcgis.com/esri-leaflet/terms-of-use/),
[TinyCLIP ONNX](https://huggingface.co/onnx-community/TinyCLIP-ViT-8M-16-Text-3M-YFCC15M-ONNX),
[TinyCLIP](https://github.com/microsoft/Cream/tree/main/TinyCLIP), [ONNX Runtime](https://github.com/microsoft/onnxruntime/blob/main/LICENSE),
[GeoNames](https://download.geonames.org/export/dump/readme.txt), [Natural Earth](https://www.naturalearthdata.com/about/terms-of-use/),
[Twemoji](https://github.com/jdecked/twemoji), [sharp-libvips notices](https://github.com/lovell/sharp-libvips/blob/main/THIRD-PARTY-NOTICES.md),
[libheif](https://github.com/strukturag/libheif), [Commons: reuse](https://commons.wikimedia.org/wiki/Commons:Reusing_content_outside_Wikimedia),
[Commons: buildings](https://commons.wikimedia.org/wiki/Commons:Freedom_of_panorama/Europe).

Not readable from here: the GNU licence FAQ, Esri's master agreement, its attribution page and its blog post about the older service.
