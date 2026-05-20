# Melody Paper Generator

Fully offline-capable **Progressive Web App** (after first load over HTTP): upload MP3/WAV, view a **WaveSurfer.js** waveform with zoom and scroll, estimate **BPM** and **beat** positions, then build **standard treble staff notation** (pitch + duration) with **VexFlow**. Edit pitches and note lengths, and export **PDF**, **PNG**, or **JSON**.

**Pitch** is estimated per **beat-to-beat interval** using **autocorrelation** on a mono sum of channels. That works best for **monophonic** lines (one note at a time: singing, whistle, sax solo). **Chords or dense mixes** will often produce wrong or missing pitches — use the **↑ / ↓** buttons on each note chip to correct by semitone.

Libraries (**Tone.js**, **WaveSurfer.js**, **VexFlow**, **jsPDF**) load from jsDelivr on first visit and are cached by the **service worker** for later offline use.

## Requirements

- A modern desktop or mobile browser (Chrome, Edge, Firefox, Safari).
- **No build step** and no backend — plain HTML/CSS/JS.

## How to run

### Option A — Static server (recommended)

Service workers and PWA install require a **secure or localhost** origin (not `file://`).

From this folder:

```bash
# Python 3
python -m http.server 8080
```

Then open `http://localhost:8080` (or `http://127.0.0.1:8080`).

Other static servers work the same (e.g. `npx serve`, VS Code Live Server).

### Option B — Open `index.html` directly

You can double-click `index.html` for a quick try, but:

- The **service worker will not register** on `file://`, so libraries may not be cached for offline use.
- Some browsers restrict features on local files.

For full **PWA / offline** behavior, use Option A once, then install or revisit while offline.

## Project layout

| File | Purpose |
|------|---------|
| `index.html` | UI shell, script tags for CDN libraries |
| `style.css` | Dark theme, responsive split layout |
| `app.js` | Upload, analysis, pitch estimation, WaveSurfer, Tone, VexFlow, export |
| `service-worker.js` | Precache shell + CDN URLs |
| `manifest.json` | PWA metadata |
| `icons/*.svg` | Maskable-style icons (SVG) |

## Keyboard shortcuts

- **Space** — play / pause (when not typing in an input)
- **← / →** — seek ±0.25 s (hold **Shift** for ±1 s)
- **+ / −** — waveform zoom (same as the zoom slider)

## Detection (short note)

- **Beats / BPM** — short-time RMS envelope peaks; BPM from median inter-onset intervals (heuristic).
- **Pitch** — autocorrelation fundamental in ~65–1200 Hz; low periodicity or low level → **rest** for that interval.

See comments and `TODO` markers in `app.js` for improvements (YIN, spectral flux, polyphonic separation, MusicXML export, etc.).

## JSON versions

- **v2** (`scoreMeasures`, pitched cells) — current export.
- **v1** (`rhythmMeasures`, duration-only) — still **importable**; non-rests default to middle **C** until you edit pitch.

## License

Use and modify freely for personal or commercial projects unless you add assets with separate licenses.
