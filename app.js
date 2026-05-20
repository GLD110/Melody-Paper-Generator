/**
 * Melody Paper Generator — main application (vanilla JS, no build).
 *
 * Upload, WaveSurfer, Tone context, beat/BPM heuristics, monophonic pitch estimation,
 * VexFlow staff notation, editor, export.
 */

(function () {
  "use strict";

  /** Application state (also serialized for JSON export). */
  const state = {
    fileName: "",
    /** @type {string|null} Blob URL for WaveSurfer */
    objectUrl: null,
    /** @type {WaveSurfer|null} */
    wavesurfer: null,
    /** @type {AudioBuffer|null} Decoded buffer for analysis */
    audioBuffer: null,
    /** Beat times in seconds, sorted */
    beats: [],
    bpm: 120,
    timeSignature: "4/4",
    /**
     * Staff notation: each measure is { notes: Array<ScoreCell> }
     * ScoreCell: { type: Vex duration token, rest: boolean, key?: string } e.g. key "f#/4"
     */
    scoreMeasures: [],
    minPxPerSec: 50,
  };

  const $ = (id) => document.getElementById(id);

  const els = {
    dropzone: $("dropzone"),
    fileInput: $("file-input"),
    fileMeta: $("file-meta"),
    btnPlay: $("btn-play"),
    btnPause: $("btn-pause"),
    btnStop: $("btn-stop"),
    volume: $("volume"),
    bpmInput: $("bpm-input"),
    bpmDetected: $("bpm-detected"),
    timesig: $("timesig"),
    btnAnalyze: $("btn-analyze"),
    zoom: $("zoom"),
    waveScroll: $("wave-scroll"),
    beatOverlay: $("beat-overlay"),
    btnAddBeat: $("btn-add-beat"),
    btnClearBeats: $("btn-clear-beats"),
    btnBuildScore: $("btn-build-score"),
    notationStatus: $("notation-status"),
    notationEmpty: $("notation-empty"),
    notationList: $("notation-list"),
    vexContainer: $("vex-container"),
    btnExportPdf: $("btn-export-pdf"),
    btnExportPng: $("btn-export-png"),
    btnExportJson: $("btn-export-json"),
    importJson: $("import-json"),
    swStatus: $("sw-status"),
  };

  /** Reused for decodeAudioData to avoid leaking many AudioContext instances. */
  let decodeAudioContext = null;
  function getDecodeAudioContext() {
    if (!decodeAudioContext) decodeAudioContext = new (window.AudioContext || window.webkitAudioContext)();
    return decodeAudioContext;
  }

  /** WaveSurfer v6 exposes playing state differently across builds. */
  function wavesurferIsPlaying(ws) {
    if (!ws) return false;
    try {
      if (typeof ws.isPlaying === "function") return ws.isPlaying();
    } catch (_) {}
    try {
      return ws.backend && !ws.backend.isPaused();
    } catch (_) {}
    return false;
  }

  // ---------------------------------------------------------------------------
  // Math helpers
  // ---------------------------------------------------------------------------

  function clamp(n, lo, hi) {
    return Math.max(lo, Math.min(hi, n));
  }

  function median(arr) {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function uniqueSortedTimes(times) {
    const t = [...new Set(times.map((x) => Number(x.toFixed(4))))].sort((a, b) => a - b);
    return t;
  }

  // ---------------------------------------------------------------------------
  /**
   * Rhythm / beat detection (offline DSP)
   *
   * We compute a short-time energy envelope (RMS in hops), then pick local maxima
   * above a relative threshold. Inter-onset intervals (IOI) between peaks give a
   * rough tempo; we take the median IOI in a sensible range and convert to BPM.
   *
   * This is a **heuristic** — dense percussion tracks work better than sparse piano.
   * TODO: onset strength via spectral flux; comb-filter / autocorrelation tempo;
   *       dynamic threshold; beat tracking (e.g. state machine aligned to grid).
   *
   * @param {AudioBuffer} buffer
   * @returns {{ bpm: number, beats: number[], debug: string }}
   */
  function analyzeBufferForBeatsAndBpm(buffer) {
    const ch0 = buffer.getChannelData(0);
    const sr = buffer.sampleRate;
    const hop = Math.max(256, Math.floor(sr / 200)); // ~5 ms blocks at 44.1k -> adjust
    const env = [];
    let i = 0;
    while (i < ch0.length) {
      let e = 0;
      const end = Math.min(i + hop, ch0.length);
      for (let j = i; j < end; j++) {
        const v = ch0[j];
        e += v * v;
      }
      env.push(Math.sqrt(e / (end - i)));
      i += hop;
    }
    if (env.length < 16) {
      return { bpm: 120, beats: [], debug: "Audio too short for analysis." };
    }

    const sorted = [...env].sort((a, b) => a - b);
    const thresh = sorted[Math.floor(sorted.length * 0.92)] * 0.35;

    const minDistFrames = Math.max(3, Math.floor(0.08 * sr / hop)); // ~80 ms between peaks
    const peaks = [];
    for (let k = 1; k < env.length - 1; k++) {
      if (env[k] > env[k - 1] && env[k] >= env[k + 1] && env[k] > thresh) {
        if (!peaks.length || k - peaks[peaks.length - 1] >= minDistFrames) peaks.push(k);
      }
    }

    const beats = peaks.map((p) => (p * hop) / sr);

    const ioi = [];
    for (let p = 1; p < peaks.length; p++) {
      const sec = ((peaks[p] - peaks[p - 1]) * hop) / sr;
      if (sec > 0.25 && sec < 1.5) ioi.push(sec);
    }

    let bpm = 120;
    if (ioi.length >= 4) {
      const m = median(ioi);
      if (m > 0) bpm = clamp(Math.round(60 / m), 40, 300);
    }

    return {
      bpm,
      beats: uniqueSortedTimes(beats),
      debug: `Peaks: ${peaks.length}, IOI samples: ${ioi.length}`,
    };
  }

  // ---------------------------------------------------------------------------
  // WaveSurfer
  // ---------------------------------------------------------------------------

  /**
   * Create or recreate WaveSurfer (used when zoom / minPxPerSec changes).
   */
  function createWaveSurfer() {
    if (state.wavesurfer) {
      try {
        state.wavesurfer.destroy();
      } catch (_) {}
      state.wavesurfer = null;
    }
    if (!els.waveScroll || typeof WaveSurfer === "undefined") return;
    const waveEl = document.getElementById("waveform");
    if (!waveEl) return;

    const ws = WaveSurfer.create({
      container: waveEl,
      waveColor: "#4ade80",
      progressColor: "#22c55e",
      cursorColor: "#fbbf24",
      height: window.matchMedia("(min-width:640px)").matches ? 140 : 120,
      barWidth: 2,
      barRadius: 2,
      responsive: true,
      scrollParent: true,
      hideScrollbar: false,
      minPxPerSec: state.minPxPerSec,
    });

    ws.on("ready", () => {
      updateFileMeta();
      syncBeatOverlaySize();
      renderBeatMarkers();
    });
    ws.on("audioprocess", () => renderBeatMarkers());
    ws.on("seek", () => renderBeatMarkers());

    state.wavesurfer = ws;
    if (state.objectUrl) ws.load(state.objectUrl);
    ws.setVolume(Number(els.volume.value) / 100);
  }

  function syncBeatOverlaySize() {
    const ws = state.wavesurfer;
    const overlay = els.beatOverlay;
    const scroll = els.waveScroll;
    if (!ws || !overlay || !scroll) return;
    let w = scroll.clientWidth || 1;
    const drawer = ws.drawer;
    if (drawer) {
      if (typeof drawer.getWidth === "function") w = Math.max(w, drawer.getWidth());
      else if (drawer.width) w = Math.max(w, drawer.width);
    }
    const wrapper = drawer && drawer.wrapper;
    if (wrapper && wrapper.scrollWidth) w = Math.max(w, wrapper.scrollWidth);
    overlay.style.width = `${Math.ceil(w)}px`;
    const h = (ws.params && ws.params.height) || 120;
    overlay.style.minHeight = `${h}px`;
    els.beatOverlay.setAttribute("aria-hidden", "false");
  }

  function renderBeatMarkers() {
    const overlay = els.beatOverlay;
    const ws = state.wavesurfer;
    if (!overlay || !ws) return;
    const dur = ws.getDuration();
    overlay.querySelectorAll(".beat-marker").forEach((n) => n.remove());
    if (!dur) return;
    const width = overlay.clientWidth || 1;
    state.beats.forEach((t) => {
      const m = document.createElement("div");
      m.className = "beat-marker";
      m.style.left = `${(t / dur) * width}px`;
      m.title = `${t.toFixed(3)}s`;
      overlay.appendChild(m);
    });
  }

  // ---------------------------------------------------------------------------
  // Tone.js — start audio context on gesture; align Transport BPM for extensions
  // ---------------------------------------------------------------------------

  async function ensureToneStarted() {
    if (typeof Tone === "undefined") return;
    await Tone.start();
    Tone.Transport.bpm.value = state.bpm;
  }

  // ---------------------------------------------------------------------------
  // Time signature + pitch (monophonic) — staff notation generation
  // ---------------------------------------------------------------------------

  function parseTimeSig(sig) {
    const [a, b] = sig.split("/").map(Number);
    return { beatsPerBar: a || 4, beatUnit: b || 4 };
  }

  /** Convert a gap in seconds to nearest eighth-note multiple (min 1 eighth). */
  function gapToEighthUnits(gapSec, bpm) {
    const eighthSec = (60 / bpm) / 2;
    const raw = gapSec / eighthSec;
    return Math.max(1, Math.round(raw));
  }

  /**
   * Monophonic pitch estimate for one time range (autocorrelation on mono sum).
   * Polyphonic or noisy audio often yields wrong notes — user can edit pitch chips.
   * TODO: YIN / McLeod; HPS for guitar; CREPE-style model (would need weight).
   *
   * @param {AudioBuffer} buffer
   * @param {number} t0Sec
   * @param {number} t1Sec
   * @returns {{ key: string, hz: number, clarity: number }|null}
   */
  function estimatePitchForTimeRange(buffer, t0Sec, t1Sec) {
    const sr = buffer.sampleRate;
    const i0 = clamp(Math.floor(t0Sec * sr), 0, buffer.length - 2);
    const i1 = clamp(Math.floor(t1Sec * sr), i0 + 256, buffer.length);
    const n = i1 - i0;
    if (n < 1024) return null;

    const x = new Float32Array(n);
    const nc = buffer.numberOfChannels;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let c = 0; c < nc; c++) s += buffer.getChannelData(c)[i0 + i];
      x[i] = s / nc;
    }
    let mean = 0;
    for (let i = 0; i < n; i++) mean += x[i];
    mean /= n;
    for (let i = 0; i < n; i++) x[i] -= mean;

    let e0 = 0;
    for (let i = 0; i < n; i++) e0 += x[i] * x[i];
    const rms = Math.sqrt(e0 / n);
    if (rms < 0.002 || e0 < 1e-12) return null;

    const minLag = Math.floor(sr / 1200);
    const maxLag = Math.min(Math.floor(sr / 65), Math.floor(n / 2) - 1);
    if (maxLag <= minLag) return null;

    let bestLag = minLag;
    let bestCorr = -Infinity;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let c = 0;
      for (let i = 0; i < n - lag; i++) c += x[i] * x[i + lag];
      if (c > bestCorr) {
        bestCorr = c;
        bestLag = lag;
      }
    }
    const clarity = bestCorr / e0;
    if (clarity < 0.2) return null;
    const hz = sr / bestLag;
    if (hz < 70 || hz > 1400) return null;

    const midiFloat = 12 * Math.log2(hz / 440) + 69;
    const midi = Math.round(clamp(midiFloat, 21, 108));
    const key = midiToVexKey(midi);
    return { key, hz, clarity };
  }

  function midiToVexKey(midi) {
    const m = Math.round(clamp(midi, 12, 108));
    const NAMES = ["c", "c#", "d", "d#", "e", "f", "f#", "g", "g#", "a", "a#", "b"];
    const oct = Math.floor(m / 12) - 1;
    const pc = ((m % 12) + 12) % 12;
    return `${NAMES[pc]}/${oct}`;
  }

  /** Parse Vex-style pitch "eb/4" or "f#/5" → MIDI number. */
  function vexKeyToMidi(key) {
    if (!key || typeof key !== "string") return 60;
    const slash = key.indexOf("/");
    if (slash < 0) return 60;
    const note = key.slice(0, slash).trim().toLowerCase();
    const oct = parseInt(key.slice(slash + 1), 10);
    if (Number.isNaN(oct)) return 60;
    const mm = note.match(/^([a-g])(#|b)?$/);
    if (!mm) return 60;
    const map = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
    let pc = map[mm[1]] + (mm[2] === "#" ? 1 : mm[2] === "b" ? -1 : 0);
    pc = ((pc % 12) + 12) % 12;
    return 12 * (oct + 1) + pc;
  }

  function formatKeyLabel(key) {
    if (!key || typeof key !== "string") return "—";
    const m = key.trim().match(/^([a-g])([#b]?)\/(\d+)$/i);
    if (!m) return key;
    const acc = m[2] === "#" ? "♯" : m[2] === "b" ? "♭" : "";
    return m[1].toUpperCase() + acc + m[3];
  }

  /**
   * Build measures from beat intervals: quantize duration to eighth grid, estimate one pitch per interval.
   * Fills incomplete bars with rests.
   */
  function buildScoreFromBeats() {
    const buffer = state.audioBuffer;
    const { beatsPerBar, beatUnit } = parseTimeSig(state.timeSignature);
    if (beatUnit !== 4) {
      els.notationStatus.textContent = "Only 4 as denominator is fully supported in this demo.";
    }
    const eighthsPerBar = beatsPerBar * 2;

    if (!state.beats.length) {
      state.scoreMeasures = [];
      els.notationStatus.textContent = "No beats — run analysis or add markers.";
      return;
    }

    const bpm = state.bpm;
    const beats = uniqueSortedTimes(state.beats);
    if (beats.length < 2) {
      state.scoreMeasures = [];
      els.notationStatus.textContent = "Need at least two beats — add markers or re-analyze.";
      renderNotationEditor();
      renderVexFlow();
      return;
    }

    const measures = [];
    let measureNotes = [];
    let usedEighths = 0;

    function flushBar() {
      while (usedEighths < eighthsPerBar) {
        const rem = eighthsPerBar - usedEighths;
        if (rem >= 4) {
          measureNotes.push({ type: "hr", rest: true });
          usedEighths += 4;
        } else if (rem >= 2) {
          measureNotes.push({ type: "qr", rest: true });
          usedEighths += 2;
        } else {
          measureNotes.push({ type: "8r", rest: true });
          usedEighths += 1;
        }
      }
      measures.push({ notes: measureNotes });
      measureNotes = [];
      usedEighths = 0;
    }

    function pushCellsFromEighths(eighthCount, cellBase) {
      while (eighthCount > 0) {
        if (eighthCount >= 4) {
          measureNotes.push({ type: "h", rest: cellBase.rest, key: cellBase.key });
          eighthCount -= 4;
        } else if (eighthCount >= 2) {
          measureNotes.push({ type: "q", rest: cellBase.rest, key: cellBase.key });
          eighthCount -= 2;
        } else {
          measureNotes.push({ type: "8", rest: cellBase.rest, key: cellBase.key });
          eighthCount -= 1;
        }
      }
    }

    for (let i = 0; i < beats.length - 1; i++) {
      const t0 = beats[i];
      const t1 = beats[i + 1];
      const gap = t1 - t0;
      const eighthUnits = gapToEighthUnits(gap, bpm);
      let det = null;
      if (buffer) det = estimatePitchForTimeRange(buffer, t0, t1);
      const cellBase = det ? { rest: false, key: det.key } : { rest: true, key: undefined };

      let left = eighthUnits;
      while (left > 0) {
        let room = eighthsPerBar - usedEighths;
        if (room <= 0) flushBar();
        room = eighthsPerBar - usedEighths;
        if (room <= 0) break;
        const take = Math.min(left, room);
        if (take <= 0) break;
        pushCellsFromEighths(take, cellBase);
        usedEighths += take;
        left -= take;
        if (usedEighths >= eighthsPerBar) flushBar();
      }
    }

    if (measureNotes.length || usedEighths > 0) {
      while (usedEighths < eighthsPerBar && usedEighths > 0) {
        const rem = eighthsPerBar - usedEighths;
        if (rem >= 4) {
          measureNotes.push({ type: "hr", rest: true });
          usedEighths += 4;
        } else if (rem >= 2) {
          measureNotes.push({ type: "qr", rest: true });
          usedEighths += 2;
        } else {
          measureNotes.push({ type: "8r", rest: true });
          usedEighths += 1;
        }
      }
      if (measureNotes.length) measures.push({ notes: measureNotes });
    }

    state.scoreMeasures = measures;
    els.notationStatus.textContent = `Built ${measures.length} measure(s). Monophonic pitch per beat interval — edit chips to correct.`;
    renderNotationEditor();
    renderVexFlow();
  }

  // ---------------------------------------------------------------------------
  // VexFlow rendering
  // ---------------------------------------------------------------------------

  function vfNoteFromCell(cell) {
    const VF = Vex.Flow;
    if (cell.rest) {
      return new VF.StaveNote({ keys: ["b/4"], duration: cell.type });
    }
    const k = cell.key && typeof cell.key === "string" ? cell.key : "c/4";
    return new VF.StaveNote({ keys: [k], duration: cell.type });
  }

  /**
   * Draw all measures into #vex-container using VexFlow (SVG backend).
   * TODO: multi-page layout; pickup measures; tuplets; dynamics.
   */
  function renderVexFlow() {
    const host = els.vexContainer;
    if (!host || typeof Vex === "undefined") return;
    host.innerHTML = "";
    if (!state.scoreMeasures.length) return;

    const VF = Vex.Flow;
    const width = Math.min(900, host.clientWidth || 800);
    const measuresPerRow = 4;
    const measureWidth = Math.max(160, Math.floor((width - 40) / measuresPerRow));
    const systems = Math.ceil(state.scoreMeasures.length / measuresPerRow);
    const h = 120 * systems + 40;
    const renderer = new VF.Renderer(host, VF.Renderer.Backends.SVG);
    renderer.resize(width + 20, h);
    const ctx = renderer.getContext();
    ctx.setFillStyle("#111");
    ctx.setStrokeStyle("#111");

    let x = 10;
    let y = 20;
    let col = 0;
    state.scoreMeasures.forEach((m, idx) => {
      const stave = new VF.Stave(x, y, measureWidth);
      if (idx === 0) {
        const ts = state.timeSignature.split("/");
        stave.addClef("treble").addTimeSignature(`${ts[0]}/${ts[1]}`);
      }
      stave.setContext(ctx).draw();

      const tickables = m.notes.map((n) => vfNoteFromCell(n));
      const voice = new VF.Voice({
        num_beats: parseTimeSig(state.timeSignature).beatsPerBar,
        beat_value: 4,
      });
      voice.setStrict(false);
      voice.addTickables(tickables);
      new VF.Formatter().joinVoices([voice]).format([voice], measureWidth - 20);
      voice.draw(ctx, stave);

      const beamRuns = [];
      let run = [];
      for (let ti = 0; ti < tickables.length; ti++) {
        const t = tickables[ti];
        const cell = m.notes[ti];
        const isEightPlay = cell && cell.type === "8" && !cell.rest;
        if (isEightPlay) run.push(t);
        else {
          if (run.length >= 2) beamRuns.push(run);
          run = [];
        }
      }
      if (run.length >= 2) beamRuns.push(run);
      beamRuns.forEach((notes) => {
        try {
          const beam = new VF.Beam(notes);
          beam.setContext(ctx).draw();
        } catch (_) {}
      });

      col += 1;
      if (col >= measuresPerRow) {
        col = 0;
        x = 10;
        y += 110;
      } else {
        x += measureWidth;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Notation editor UI
  // ---------------------------------------------------------------------------

  const DUR_CYCLE = [
    { type: "8", rest: false },
    { type: "q", rest: false },
    { type: "h", rest: false },
    { type: "8r", rest: true },
    { type: "qr", rest: true },
    { type: "hr", rest: true },
  ];

  function cycleCell(cell) {
    const i = DUR_CYCLE.findIndex((d) => d.type === cell.type && d.rest === cell.rest);
    const next = DUR_CYCLE[(i + 1 + DUR_CYCLE.length) % DUR_CYCLE.length];
    cell.type = next.type;
    cell.rest = next.rest;
    if (cell.rest) delete cell.key;
    else if (!cell.key) cell.key = "c/4";
  }

  function transposeCell(cell, delta) {
    if (cell.rest || !cell.key) return;
    const n = clamp(vexKeyToMidi(cell.key) + delta, 21, 108);
    cell.key = midiToVexKey(n);
  }

  function renderNotationEditor() {
    const list = els.notationList;
    const empty = els.notationEmpty;
    if (!state.scoreMeasures.length) {
      list.classList.add("hidden");
      empty.classList.remove("hidden");
      return;
    }
    empty.classList.add("hidden");
    list.classList.remove("hidden");
    list.innerHTML = "";
    state.scoreMeasures.forEach((m, mi) => {
      const row = document.createElement("div");
      row.className = "measure-row";
      const idx = document.createElement("span");
      idx.className = "idx";
      idx.textContent = `M${mi + 1}`;
      row.appendChild(idx);

      m.notes.forEach((cell) => {
        const wrap = document.createElement("span");
        wrap.className = "note-chip-wrap";

        const chip = document.createElement("span");
        chip.className = "note-chip" + (cell.rest ? " rest" : "");
        chip.textContent = cell.rest ? cell.type : `${formatKeyLabel(cell.key)} · ${cell.type}`;
        chip.title = "Click: cycle duration / rest";
        chip.addEventListener("click", () => {
          cycleCell(cell);
          renderNotationEditor();
          renderVexFlow();
        });

        if (!cell.rest) {
          const up = document.createElement("button");
          up.type = "button";
          up.className = "pitch-btn";
          up.textContent = "↑";
          up.title = "Half step up";
          up.addEventListener("click", (ev) => {
            ev.stopPropagation();
            transposeCell(cell, 1);
            renderNotationEditor();
            renderVexFlow();
          });
          const down = document.createElement("button");
          down.type = "button";
          down.className = "pitch-btn";
          down.textContent = "↓";
          down.title = "Half step down";
          down.addEventListener("click", (ev) => {
            ev.stopPropagation();
            transposeCell(cell, -1);
            renderNotationEditor();
            renderVexFlow();
          });
          wrap.append(chip, up, down);
        } else {
          wrap.appendChild(chip);
        }

        row.appendChild(wrap);
      });

      const tools = document.createElement("div");
      tools.className = "note-tools";
      const splitBtn = document.createElement("button");
      splitBtn.type = "button";
      splitBtn.textContent = "Split last";
      splitBtn.addEventListener("click", () => {
        if (!m.notes.length) return;
        const last = m.notes[m.notes.length - 1];
        const k = last.key || "c/4";
        if (last.type === "h" && !last.rest) {
          m.notes.splice(
            m.notes.length - 1,
            1,
            { type: "q", rest: false, key: k },
            { type: "q", rest: false, key: k }
          );
        } else if (last.type === "q" && !last.rest) {
          m.notes.splice(
            m.notes.length - 1,
            1,
            { type: "8", rest: false, key: k },
            { type: "8", rest: false, key: k }
          );
        } else if (last.type === "8" && !last.rest) {
          els.notationStatus.textContent = "Split: eighth already smallest in this demo.";
        } else {
          els.notationStatus.textContent = "Split applies to non-rest half/quarter.";
        }
        renderNotationEditor();
        renderVexFlow();
      });
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.textContent = "+ note";
      addBtn.addEventListener("click", () => {
        m.notes.push({ type: "q", rest: false, key: "c/4" });
        renderNotationEditor();
        renderVexFlow();
      });
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.textContent = "− last";
      rmBtn.addEventListener("click", () => {
        m.notes.pop();
        renderNotationEditor();
        renderVexFlow();
      });
      tools.append(splitBtn, addBtn, rmBtn);
      row.appendChild(tools);
      list.appendChild(row);
    });
  }

  // ---------------------------------------------------------------------------
  // Export
  // ---------------------------------------------------------------------------

  function projectToJson() {
    return {
      version: 2,
      fileName: state.fileName,
      bpm: state.bpm,
      timeSignature: state.timeSignature,
      beats: state.beats,
      scoreMeasures: state.scoreMeasures,
      duration: state.wavesurfer ? state.wavesurfer.getDuration() : null,
    };
  }

  function downloadBlob(filename, blob) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  /**
   * Rasterize the first SVG in #vex-container to PNG (data URL).
   * TODO: multi-page high-DPI export; embed fonts for Bravura consistency.
   */
  function exportNotationPng() {
    const svg = els.vexContainer.querySelector("svg");
    if (!svg) {
      alert("Nothing to export — build staff notation first.");
      return;
    }
    const xml = new XMLSerializer().serializeToString(svg);
    const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      const scale = 2;
      canvas.width = img.width * scale;
      canvas.height = img.height * scale;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      ctx.drawImage(img, 0, 0);
      canvas.toBlob((pngBlob) => {
        if (pngBlob) downloadBlob("music-sheet.png", pngBlob);
        URL.revokeObjectURL(url);
      }, "image/png");
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      alert("PNG export failed (SVG rasterize).");
    };
    img.src = url;
  }

  /**
   * PDF via jsPDF: rasterize notation SVG like PNG, then addImage.
   * TODO: vector PDF via pdf-lib + path ops; page size from notation bounds.
   */
  function exportNotationPdf() {
    const svg = els.vexContainer.querySelector("svg");
    if (!svg) {
      alert("Nothing to export — build staff notation first.");
      return;
    }
    const jspdf = window.jspdf;
    if (!jspdf || !jspdf.jsPDF) {
      alert("jsPDF not loaded.");
      return;
    }
    const xml = new XMLSerializer().serializeToString(svg);
    const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const pdf = new jspdf.jsPDF({ orientation: "landscape", unit: "pt", format: "a4" });
      const pageW = pdf.internal.pageSize.getWidth();
      const pageH = pdf.internal.pageSize.getHeight();
      const margin = 24;
      const maxW = pageW - margin * 2;
      const maxH = pageH - margin * 2;
      const r = Math.min(maxW / img.width, maxH / img.height);
      const w = img.width * r;
      const h = img.height * r;
      const x = (pageW - w) / 2;
      const y = (pageH - h) / 2;
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0);
      const data = canvas.toDataURL("image/png");
      pdf.addImage(data, "PNG", x, y, w, h);
      pdf.save("music-sheet.pdf");
      URL.revokeObjectURL(url);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      alert("PDF export failed (SVG rasterize).");
    };
    img.src = url;
  }

  function exportJson() {
    const blob = new Blob([JSON.stringify(projectToJson(), null, 2)], { type: "application/json" });
    downloadBlob("melody-project.json", blob);
  }

  /** Migrate v1 rhythm-only JSON to score cells with default pitch. */
  function migrateLegacyMeasures(input) {
    if (!Array.isArray(input)) return [];
    return JSON.parse(JSON.stringify(input)).map((m) => ({
      notes: (m.notes || []).map((n) => {
        if (n.rest) return { type: n.type, rest: true };
        return { type: n.type, rest: false, key: typeof n.key === "string" ? n.key : "c/4" };
      }),
    }));
  }

  function importProjectJson(text) {
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      alert("Invalid JSON.");
      return;
    }
    state.fileName = data.fileName || "";
    state.bpm = data.bpm || 120;
    state.timeSignature = data.timeSignature || "4/4";
    state.beats = Array.isArray(data.beats) ? data.beats.map(Number) : [];
    let raw = [];
    if (Array.isArray(data.scoreMeasures)) raw = data.scoreMeasures;
    else if (Array.isArray(data.rhythmMeasures)) raw = data.rhythmMeasures;
    state.scoreMeasures = migrateLegacyMeasures(raw);
    els.bpmInput.value = String(state.bpm);
    if ([...els.timesig.options].some((o) => o.value === state.timeSignature)) {
      els.timesig.value = state.timeSignature;
    } else {
      els.timesig.value = "4/4";
      state.timeSignature = "4/4";
    }
    els.notationStatus.textContent = "Project imported. Re-upload audio to restore waveform if needed.";
    renderBeatMarkers();
    renderNotationEditor();
    renderVexFlow();
    updateFileMeta();
  }

  // ---------------------------------------------------------------------------
  // File / UI
  // ---------------------------------------------------------------------------

  function updateFileMeta() {
    if (!state.fileName && !state.wavesurfer) {
      els.fileMeta.classList.add("hidden");
      return;
    }
    const dur = state.wavesurfer && state.wavesurfer.getDuration();
    els.fileMeta.classList.remove("hidden");
    els.fileMeta.textContent = dur
      ? `${state.fileName || "Audio"} — ${dur.toFixed(2)}s`
      : state.fileName || "Audio";
  }

  function loadAudioFile(file) {
    if (!file) return;
    const ok = /\.(mp3|wav)$/i.test(file.name) || /audio\/(mpeg|wav)/i.test(file.type);
    if (!ok) {
      alert("Please choose an MP3 or WAV file.");
      return;
    }
    if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
    state.fileName = file.name;
    state.objectUrl = URL.createObjectURL(file);
    state.scoreMeasures = [];
    renderNotationEditor();
    renderVexFlow();

    decodeFileToBuffer(file).then((buf) => {
      state.audioBuffer = buf;
      runAnalysis();
    });

    createWaveSurfer();
  }

  function decodeFileToBuffer(file) {
    return file.arrayBuffer().then((ab) => {
      const ctx = getDecodeAudioContext();
      return ctx.decodeAudioData(ab.slice(0));
    });
  }

  function runAnalysis() {
    if (!state.audioBuffer) return;
    const { bpm, beats, debug } = analyzeBufferForBeatsAndBpm(state.audioBuffer);
    state.bpm = bpm;
    state.beats = beats;
    els.bpmInput.value = String(bpm);
    els.bpmDetected.textContent = `Detected: ~${bpm} BPM (${debug})`;
    renderBeatMarkers();
    const ws = state.wavesurfer;
    if (ws && typeof ws.getDuration === "function" && ws.getDuration() > 0) syncBeatOverlaySize();
  }

  // ---------------------------------------------------------------------------
  // Service worker
  // ---------------------------------------------------------------------------

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) {
      els.swStatus.textContent = "Service workers not supported (open via http://localhost for PWA).";
      return;
    }
    if (location.protocol === "file:") {
      els.swStatus.textContent = "Opened as file:// — use a static server for offline install.";
      return;
    }
    navigator.serviceWorker
      .register("./service-worker.js")
      .then(() => {
        els.swStatus.textContent = "Offline cache: service worker registered.";
        els.swStatus.classList.add("ok");
      })
      .catch((e) => {
        els.swStatus.textContent = `SW register failed: ${e.message}`;
      });
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  function wireUi() {
    els.dropzone.addEventListener("click", () => els.fileInput.click());
    els.fileInput.addEventListener("change", (e) => loadAudioFile(e.target.files[0]));

    els.dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      els.dropzone.classList.add("dragover");
    });
    els.dropzone.addEventListener("dragleave", () => els.dropzone.classList.remove("dragover"));
    els.dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      els.dropzone.classList.remove("dragover");
      const f = e.dataTransfer.files[0];
      if (f) loadAudioFile(f);
    });

    els.btnPlay.addEventListener("click", async () => {
      await ensureToneStarted();
      if (state.wavesurfer) state.wavesurfer.play();
    });
    els.btnPause.addEventListener("click", () => state.wavesurfer && state.wavesurfer.pause());
    els.btnStop.addEventListener("click", () => {
      if (state.wavesurfer) {
        state.wavesurfer.pause();
        state.wavesurfer.seekTo(0);
      }
    });
    els.volume.addEventListener("input", () => {
      if (state.wavesurfer) state.wavesurfer.setVolume(Number(els.volume.value) / 100);
    });

    els.bpmInput.addEventListener("change", () => {
      state.bpm = clamp(Number(els.bpmInput.value) || 120, 40, 300);
      els.bpmInput.value = String(state.bpm);
      if (typeof Tone !== "undefined") Tone.Transport.bpm.value = state.bpm;
    });

    els.timesig.addEventListener("change", () => {
      state.timeSignature = els.timesig.value;
    });

    els.btnAnalyze.addEventListener("click", () => runAnalysis());

    els.zoom.addEventListener("input", () => {
      state.minPxPerSec = clamp(Number(els.zoom.value), 10, 400);
      const cur = state.wavesurfer ? state.wavesurfer.getCurrentTime() : 0;
      createWaveSurfer();
      const ws = state.wavesurfer;
      if (!ws) return;
      const onReady = () => {
        const d = ws.getDuration();
        if (d) ws.seekTo(cur / d);
        syncBeatOverlaySize();
        renderBeatMarkers();
        try {
          ws.un("ready", onReady);
        } catch (_) {}
      };
      if (typeof ws.getDuration === "function" && ws.getDuration() > 0) onReady();
      else if (typeof ws.on === "function") ws.on("ready", onReady);
    });

    window.addEventListener("resize", () => {
      syncBeatOverlaySize();
      renderBeatMarkers();
      renderVexFlow();
    });

    els.btnAddBeat.addEventListener("click", () => {
      if (!state.wavesurfer) return;
      const t = state.wavesurfer.getCurrentTime();
      state.beats = uniqueSortedTimes([...state.beats, t]);
      renderBeatMarkers();
    });
    els.btnClearBeats.addEventListener("click", () => {
      state.beats = [];
      renderBeatMarkers();
    });

    els.beatOverlay.addEventListener("click", (e) => {
      if (!state.wavesurfer) return;
      const rect = els.beatOverlay.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const dur = state.wavesurfer.getDuration();
      if (!dur) return;
      const tClick = (x / els.beatOverlay.clientWidth) * dur;
      const thr = 0.03 + 0.02 * (120 / state.minPxPerSec);
      let best = -1;
      let bestD = Infinity;
      state.beats.forEach((t, i) => {
        const d = Math.abs(t - tClick);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      });
      if (best >= 0 && bestD < thr) {
        state.beats.splice(best, 1);
        state.beats = uniqueSortedTimes(state.beats);
        renderBeatMarkers();
      }
    });

    els.btnBuildScore.addEventListener("click", () => buildScoreFromBeats());

    els.btnExportPng.addEventListener("click", () => exportNotationPng());
    els.btnExportPdf.addEventListener("click", () => exportNotationPdf());
    els.btnExportJson.addEventListener("click", () => exportJson());
    els.importJson.addEventListener("change", (e) => {
      const f = e.target.files[0];
      if (!f) return;
      f.text().then(importProjectJson);
      e.target.value = "";
    });

    document.addEventListener("keydown", (e) => {
      const tag = (e.target && e.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.code === "Space") {
        e.preventDefault();
        if (state.wavesurfer && wavesurferIsPlaying(state.wavesurfer)) state.wavesurfer.pause();
        else {
          ensureToneStarted().then(() => state.wavesurfer && state.wavesurfer.play());
        }
      } else if (e.code === "ArrowRight" && state.wavesurfer) {
        e.preventDefault();
        const d = state.wavesurfer.getDuration();
        const t = clamp(state.wavesurfer.getCurrentTime() + (e.shiftKey ? 1 : 0.25), 0, d);
        state.wavesurfer.seekTo(t / d);
      } else if (e.code === "ArrowLeft" && state.wavesurfer) {
        e.preventDefault();
        const d = state.wavesurfer.getDuration();
        const t = clamp(state.wavesurfer.getCurrentTime() - (e.shiftKey ? 1 : 0.25), 0, d);
        state.wavesurfer.seekTo(t / d);
      } else if (e.code === "Equal" || e.code === "NumpadAdd") {
        els.zoom.value = String(clamp(Number(els.zoom.value) + 10, 10, 400));
        els.zoom.dispatchEvent(new Event("input"));
      } else if (e.code === "Minus" || e.code === "NumpadSubtract") {
        els.zoom.value = String(clamp(Number(els.zoom.value) - 10, 10, 400));
        els.zoom.dispatchEvent(new Event("input"));
      }
    });
  }

  function init() {
    wireUi();
    createWaveSurfer();
    registerServiceWorker();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
