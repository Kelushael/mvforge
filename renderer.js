'use strict';

const { ipcRenderer } = require('electron');
const MusicTempo       = require('music-tempo');
const path             = require('path');
const fs               = require('fs');

// ── State ─────────────────────────────────────────────────────────────────────
const state = {
    filePath:    null,
    audioBuffer: null,
    bpm:         null,
    duration:    null,
    grid:        null,
    lyricsGrid:  [],
    pythonCmd:   null,
    clips:       [],   // [{name, path, duration}]
};

// ── DOM ───────────────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);

const el = {
    dropSection:    $('dropSection'),
    dropZone:       $('dropZone'),
    mainContent:    $('mainContent'),
    browseBtn:      $('browseBtn'),
    bpmInput:       $('bpmInput'),
    redetectBtn:    $('redetectBtn'),
    trackName:      $('trackName'),
    trackDuration:  $('trackDuration'),
    transcribeBtn:  $('transcribeBtn'),
    manualBtn:      $('manualBtn'),
    statusBar:      $('statusBar'),
    statusText:     $('statusText'),
    manualModal:    $('manualModal'),
    lyricsInput:    $('lyricsInput'),
    manualCancelBtn:$('manualCancelBtn'),
    manualApplyBtn: $('manualApplyBtn'),
    lyricsSection:  $('lyricsSection'),
    lyricsGrid:     $('lyricsGrid'),
    wordCount:      $('wordCount'),
    exportBar:      $('exportBar'),
    exportJson:        $('exportJson'),
    exportLrc:         $('exportLrc'),
    resetBtn:          $('resetBtn'),
    headerStatus:      $('headerStatus'),
    waveformCanvas:    $('waveformCanvas'),
    timelineCanvas:    $('timelineCanvas'),
    waveformScroll:    $('waveformScroll'),
    timelineScroll:    $('timelineScroll'),
    // Footage tracker
    footageSection:    $('footageSection'),
    footageFill:       $('footageFill'),
    footagePct:        $('footagePct'),
    footageAdded:      $('footageAdded'),
    footageRemaining:  $('footageRemaining'),
    footageTotal:      $('footageTotal'),
    footageClearBtn:   $('footageClearBtn'),
    clipDrop:          $('clipDrop'),
    clipList:          $('clipList'),
};

// ── Colors ────────────────────────────────────────────────────────────────────
const C = {
    bg:       '#0a0a0a',
    surface:  '#141414',
    border:   '#262626',
    text:     '#e2e2e2',
    muted:    '#444',
    muted2:   '#666',
    downbeat: '#ff4757',
    half:     '#ff7f50',
    quarter:  '#ffd32a',
    offbeat:  '#2ed573',
    waveform: '#1e3a5f',
    ruler:    '#181818',
};

// ── Grid Math ─────────────────────────────────────────────────────────────────
function calcGrid(bpm) {
    const q = 60.0 / bpm;
    return {
        eighth_note:    q / 2,
        quarter_note:   q,
        half_note:      q * 2,
        downbeat_whole: q * 4,
    };
}

function snapToGrid(t, eighth) {
    return Math.round(t / eighth) * eighth;
}

function classifyBeat(snapped, grid) {
    const { quarter_note: q, half_note: h, downbeat_whole: db } = grid;
    const eps = 1e-4;
    const near = (v, mod) => {
        const r = ((v % mod) + mod) % mod;
        return r < eps || (mod - r) < eps;
    };
    if (near(snapped, db)) return 'downbeat';
    if (near(snapped, h))  return 'half';
    if (near(snapped, q))  return 'quarter';
    return 'offbeat';
}

function updateGridStats() {
    const { bpm, duration, grid } = state;
    if (!bpm || !duration || !grid) return;

    const fmt   = (s) => s.toFixed(4) + 's';
    const cuts  = (iv) => Math.floor(duration / iv).toLocaleString();

    $('statDownbeat').textContent     = fmt(grid.downbeat_whole);
    $('statDownbeatCount').textContent = cuts(grid.downbeat_whole) + ' cuts';
    $('statHalf').textContent          = fmt(grid.half_note);
    $('statHalfCount').textContent     = cuts(grid.half_note) + ' cuts';
    $('statQuarter').textContent       = fmt(grid.quarter_note);
    $('statQuarterCount').textContent  = cuts(grid.quarter_note) + ' cuts';
    $('statOffbeat').textContent       = fmt(grid.eighth_note);
    $('statOffbeatCount').textContent  = cuts(grid.eighth_note) + ' cuts';
}

// ── Audio Loading ─────────────────────────────────────────────────────────────
async function loadAudioFile(filePath) {
    setStatus('Loading audio...');
    const audioCtx  = new AudioContext();
    state.audioCtx  = audioCtx;
    const nodeBuf   = fs.readFileSync(filePath);
    const arrayBuf  = nodeBuf.buffer.slice(
        nodeBuf.byteOffset,
        nodeBuf.byteOffset + nodeBuf.byteLength
    );

    const audioBuffer = await audioCtx.decodeAudioData(arrayBuf);
    state.audioBuffer = audioBuffer;
    state.duration    = audioBuffer.duration;
    state.filePath    = filePath;

    const m = Math.floor(audioBuffer.duration / 60);
    const s = Math.floor(audioBuffer.duration % 60);
    el.trackName.textContent     = path.basename(filePath);
    el.trackDuration.textContent = `${m}:${s.toString().padStart(2, '0')}`;

    return audioBuffer;
}

async function detectBPM(audioBuffer) {
    setStatus('Detecting BPM...');
    try {
        const channelData = audioBuffer.getChannelData(0);
        const mt = new MusicTempo(channelData);
        const bpm = mt.tempo;
        if (bpm >= 40 && bpm <= 280) return Math.round(bpm * 10) / 10;
    } catch (e) {
        console.warn('music-tempo error:', e);
    }
    return null;
}

// ── Canvas: Pixel-per-beat layout ─────────────────────────────────────────────
const PX_PER_BEAT = 30; // pixels per quarter note at 1x zoom

function canvasWidth() {
    const { bpm, duration } = state;
    if (!bpm || !duration) return 800;
    return Math.ceil((duration / (60 / bpm)) * PX_PER_BEAT) + 60;
}

function timeToX(t) {
    return (t / state.duration) * canvasWidth();
}

// ── Canvas: Waveform ──────────────────────────────────────────────────────────
function drawWaveform() {
    const { audioBuffer } = state;
    if (!audioBuffer) return;

    const dpr      = window.devicePixelRatio || 1;
    const dispW    = canvasWidth();
    const dispH    = 56;
    const cnv      = el.waveformCanvas;

    cnv.width        = dispW * dpr;
    cnv.height       = dispH * dpr;
    cnv.style.width  = dispW + 'px';
    cnv.style.height = dispH + 'px';

    const ctx  = cnv.getContext('2d');
    ctx.scale(dpr, dpr);

    ctx.fillStyle = C.surface;
    ctx.fillRect(0, 0, dispW, dispH);

    const data  = audioBuffer.getChannelData(0);
    const step  = Math.max(1, Math.floor(data.length / dispW));
    const mid   = dispH / 2;

    ctx.strokeStyle = C.waveform;
    ctx.lineWidth   = 1;

    for (let i = 0; i < dispW; i++) {
        let mn = 0, mx = 0;
        for (let j = 0; j < step; j++) {
            const s = data[i * step + j] || 0;
            if (s < mn) mn = s;
            if (s > mx) mx = s;
        }
        ctx.beginPath();
        ctx.moveTo(i + 0.5, mid + mn * mid * 0.95);
        ctx.lineTo(i + 0.5, mid + mx * mid * 0.95);
        ctx.stroke();
    }

    // Center line
    ctx.strokeStyle = C.border;
    ctx.lineWidth   = 1;
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(dispW, mid);
    ctx.stroke();
}

// ── Canvas: Beat Grid Timeline ────────────────────────────────────────────────
function drawTimeline() {
    const { bpm, duration, grid, lyricsGrid } = state;
    if (!bpm || !duration) return;

    const dpr   = window.devicePixelRatio || 1;
    const dispW = canvasWidth();
    const dispH = 90;
    const cnv   = el.timelineCanvas;

    cnv.width        = dispW * dpr;
    cnv.height       = dispH * dpr;
    cnv.style.width  = dispW + 'px';
    cnv.style.height = dispH + 'px';

    const ctx = cnv.getContext('2d');
    ctx.scale(dpr, dpr);

    // Background
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, dispW, dispH);

    const RULER_H = 18;
    const GRID_H  = dispH - RULER_H;

    // Ruler background
    ctx.fillStyle = C.ruler;
    ctx.fillRect(0, 0, dispW, RULER_H);

    // Time ruler ticks + labels
    ctx.fillStyle  = C.muted2;
    ctx.font       = '9px monospace';
    ctx.textAlign  = 'left';

    const secStep = duration > 120 ? 10 : duration > 60 ? 5 : 2;
    for (let sec = 0; sec <= duration; sec += secStep) {
        const x = timeToX(sec);
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        ctx.fillStyle = C.border;
        ctx.fillRect(x, 0, 1, RULER_H);
        ctx.fillStyle = C.muted2;
        ctx.fillText(`${m}:${s.toString().padStart(2, '0')}`, x + 3, RULER_H - 5);
    }

    // Beat grid lines — draw finest first so coarser overdraw
    const drawGrid = (interval, color, heightFraction, opacity, width) => {
        ctx.globalAlpha = opacity;
        ctx.strokeStyle = color;
        ctx.lineWidth   = width;
        for (let t = 0; t <= duration + interval / 2; t += interval) {
            const x = timeToX(t);
            const lineH = GRID_H * heightFraction;
            ctx.beginPath();
            ctx.moveTo(x, RULER_H + GRID_H - lineH);
            ctx.lineTo(x, dispH);
            ctx.stroke();
        }
        ctx.globalAlpha = 1;
    };

    drawGrid(grid.eighth_note,    C.offbeat,  0.18, 0.30, 0.5);
    drawGrid(grid.quarter_note,   C.quarter,  0.35, 0.45, 0.7);
    drawGrid(grid.half_note,      C.half,     0.58, 0.60, 1.0);
    drawGrid(grid.downbeat_whole, C.downbeat, 1.00, 0.90, 1.5);

    // Measure numbers on downbeats
    ctx.fillStyle = C.downbeat + 'aa';
    ctx.font      = '8px monospace';
    ctx.textAlign = 'center';
    let measure = 1;
    for (let t = 0; t <= duration; t += grid.downbeat_whole) {
        const x = timeToX(t);
        ctx.fillText(measure, x, RULER_H + 10);
        measure++;
    }

    // Word markers
    if (lyricsGrid.length) {
        const color = { downbeat: C.downbeat, half: C.half, quarter: C.quarter, offbeat: C.offbeat };

        ctx.font      = '8px monospace';
        ctx.textAlign = 'left';

        for (const entry of lyricsGrid) {
            const x  = timeToX(entry.snapped_start);
            const cl = color[entry.type];

            // Dot
            ctx.fillStyle = cl;
            ctx.beginPath();
            ctx.arc(x, RULER_H + 4, 2.5, 0, Math.PI * 2);
            ctx.fill();

            // Rotated label
            ctx.save();
            ctx.translate(x + 3, dispH - 3);
            ctx.rotate(-Math.PI / 2);
            ctx.fillStyle = cl + 'cc';
            ctx.textAlign = 'left';
            ctx.fillText(entry.word, 0, 0);
            ctx.restore();
        }
    }
}

// ── Sync scroll between waveform and timeline ─────────────────────────────────
function syncScroll(src, dst) {
    dst.scrollLeft = src.scrollLeft;
}

el.waveformScroll.addEventListener('scroll', () => syncScroll(el.waveformScroll, el.timelineScroll));
el.timelineScroll.addEventListener('scroll', () => syncScroll(el.timelineScroll, el.waveformScroll));

// ── Lyrics Grid UI ────────────────────────────────────────────────────────────
function renderLyricsGrid() {
    el.lyricsGrid.innerHTML = '';

    for (const entry of state.lyricsGrid) {
        const chip = document.createElement('div');
        chip.className = `word-chip ${entry.type}`;
        chip.title     = `${entry.snapped_start.toFixed(4)}s · ${entry.type}`;

        const wordEl   = document.createElement('div');
        wordEl.className = 'chip-word';
        wordEl.textContent = entry.word;

        const timeEl   = document.createElement('div');
        timeEl.className = 'chip-time';
        timeEl.textContent = entry.snapped_start.toFixed(3) + 's';

        chip.appendChild(wordEl);
        chip.appendChild(timeEl);
        el.lyricsGrid.appendChild(chip);
    }

    el.wordCount.textContent = `· ${state.lyricsGrid.length} words`;
    el.lyricsSection.classList.remove('hidden');
    el.exportBar.classList.remove('hidden');
}

// ── Process raw words → grid entries ─────────────────────────────────────────
function processWords(words) {
    // words: [{word, start}] or [{word, raw_start}]
    const { grid } = state;
    state.lyricsGrid = words.map((w) => {
        const raw     = parseFloat(w.start ?? w.raw_start ?? 0);
        const snapped = snapToGrid(raw, grid.eighth_note);
        return {
            word:          w.word,
            raw_start:     parseFloat(raw.toFixed(4)),
            snapped_start: parseFloat(snapped.toFixed(4)),
            type:          classifyBeat(snapped, grid),
        };
    });

    renderLyricsGrid();
    drawTimeline(); // Re-draw with word markers
}

function distributeManualLyrics(text) {
    const words      = text.trim().split(/\s+/).filter(Boolean);
    const { duration, grid } = state;
    const totalBeats = Math.floor(duration / grid.quarter_note);
    const step       = Math.max(1, Math.floor(totalBeats / words.length));

    processWords(words.map((word, i) => ({
        word,
        start: i * step * grid.quarter_note,
    })));
}

// ── Status helpers ────────────────────────────────────────────────────────────
function setStatus(msg) {
    if (msg) {
        el.statusBar.classList.remove('hidden');
        el.statusText.textContent    = msg;
        el.headerStatus.textContent  = msg;
    } else {
        el.statusBar.classList.add('hidden');
        el.headerStatus.textContent  = '';
    }
}

// ── BPM apply ────────────────────────────────────────────────────────────────
function applyBPM(bpm) {
    if (!bpm || bpm <= 0) return;
    state.bpm    = bpm;
    state.grid   = calcGrid(bpm);
    el.bpmInput.value = bpm;
    updateGridStats();
    drawTimeline();

    // Re-snap existing lyrics to new grid
    if (state.lyricsGrid.length) {
        processWords(state.lyricsGrid.map((e) => ({ word: e.word, start: e.raw_start })));
    }
    buildHyperFrames();
}

// ── Main file handler ─────────────────────────────────────────────────────────
async function handleFile(filePath) {
    if (!filePath) return;

    el.dropSection.classList.add('hidden');
    el.mainContent.classList.remove('hidden');

    try {
        const audioBuffer = await loadAudioFile(filePath);
        const detected    = await detectBPM(audioBuffer);

        applyBPM(detected || 120);
        drawWaveform();
        drawTimeline();
        setStatus(null);

        if (!detected) {
            el.bpmInput.focus();
            el.bpmInput.select();
            setStatus('BPM detection failed — enter BPM manually');
        }
    } catch (err) {
        setStatus('Error: ' + err.message);
        console.error(err);
    }
}

// ── Transcription ─────────────────────────────────────────────────────────────
async function handleTranscribe() {
    if (!state.filePath || !state.pythonCmd) return;

    el.transcribeBtn.disabled = true;
    setStatus('Loading Whisper model...');

    const onProgress = (_, msg) => {
        if (msg) setStatus(msg.slice(0, 100));
    };
    ipcRenderer.on('transcribe-progress', onProgress);

    const result = await ipcRenderer.invoke('transcribe', {
        audioPath:  state.filePath,
        pythonCmd:  state.pythonCmd,
        modelSize:  'base',
    });

    ipcRenderer.removeListener('transcribe-progress', onProgress);
    el.transcribeBtn.disabled = false;

    if (!result.ok) {
        setStatus('Transcription failed: ' + result.error);
        return;
    }

    setStatus(null);
    processWords(result.data.words);
}

// ── Export ────────────────────────────────────────────────────────────────────
function buildJSON() {
    const { bpm, duration, grid, lyricsGrid, filePath } = state;
    return JSON.stringify({
        metadata: {
            track:            path.basename(filePath),
            bpm:              Math.round(bpm * 100) / 100,
            duration_seconds: Math.round(duration * 100) / 100,
            grid_intervals: {
                quarter_note:   parseFloat(grid.quarter_note.toFixed(6)),
                eighth_note:    parseFloat(grid.eighth_note.toFixed(6)),
                half_note:      parseFloat(grid.half_note.toFixed(6)),
                downbeat_whole: parseFloat(grid.downbeat_whole.toFixed(6)),
            },
        },
        lyrics_grid: lyricsGrid,
    }, null, 4);
}

function buildLRC() {
    return state.lyricsGrid.map((e) => {
        const t = e.snapped_start;
        const m = Math.floor(t / 60);
        const s = t % 60;
        return `[${m.toString().padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}] ${e.word}`;
    }).join('\n');
}

async function handleExportJSON() {
    const base  = path.basename(state.filePath, path.extname(state.filePath));
    const saved = await ipcRenderer.invoke('save-file', {
        content: buildJSON(), defaultName: base + '_grid.json', ext: 'json',
    });
    if (saved) el.headerStatus.textContent = 'Saved: ' + path.basename(saved);
}

async function handleExportLRC() {
    const base  = path.basename(state.filePath, path.extname(state.filePath));
    const saved = await ipcRenderer.invoke('save-file', {
        content: buildLRC(), defaultName: base + '.lrc', ext: 'lrc',
    });
    if (saved) el.headerStatus.textContent = 'Saved: ' + path.basename(saved);
}

// ── Reset ─────────────────────────────────────────────────────────────────────
function resetApp() {
    Object.assign(state, {
        filePath: null, audioBuffer: null, bpm: null,
        duration: null, grid: null, lyricsGrid: [], clips: [], audioCtx: null,
    });
    stopPlayback();
    comp.hyperFrames    = [];
    comp.videoEls       = {};
    comp.playhead       = 0;
    comp.decodedBuffer  = null;
    comp.hfResolution   = 'downbeat_whole';
    comp.lastBeatIdx    = -1;
    comp.lastMeasureIdx = -1;
    updatePlayheadUI();
    renderHyperFramesStrip();
    el.mainContent.classList.add('hidden');
    el.dropSection.classList.remove('hidden');
    el.lyricsSection.classList.add('hidden');
    el.exportBar.classList.add('hidden');
    el.lyricsGrid.innerHTML = '';
    el.headerStatus.textContent = '';
    setStatus(null);
}

// ── Init: find Python ─────────────────────────────────────────────────────────
async function initPython() {
    state.pythonCmd = await ipcRenderer.invoke('find-python');
    if (!state.pythonCmd) {
        el.transcribeBtn.disabled = true;
        el.transcribeBtn.title    = 'Python not found — use Paste Lyrics';
    }
}

// ── Footage Tracker ───────────────────────────────────────────────────────────

function fmtSec(sec) {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
}

// Get duration from any media file via hidden HTML5 element
function getMediaDuration(filePath) {
    return new Promise((resolve) => {
        const safeUrl = `file://${filePath.replace(/\\/g, '/')}`;
        const vid = document.createElement('video');
        vid.preload = 'metadata';
        vid.onloadedmetadata = () => resolve(isFinite(vid.duration) ? vid.duration : null);
        vid.onerror = () => {
            // Fallback: try as audio
            const aud = document.createElement('audio');
            aud.preload = 'metadata';
            aud.onloadedmetadata = () => resolve(isFinite(aud.duration) ? aud.duration : null);
            aud.onerror = () => resolve(null);
            aud.src = safeUrl;
        };
        vid.src = safeUrl;
    });
}

async function addClips(filePaths) {
    for (const fp of filePaths) {
        const dur = await getMediaDuration(fp);
        if (dur && dur > 0) {
            state.clips.push({ name: path.basename(fp), path: fp, duration: dur });
        }
    }
    updateFootageTracker();
}

function removeClip(index) {
    state.clips.splice(index, 1);
    updateFootageTracker();
}

function clearClips() {
    state.clips = [];
    updateFootageTracker();
}

function updateFootageTracker() {
    const songDur   = state.duration || 0;
    const totalClip = state.clips.reduce((s, c) => s + c.duration, 0);
    const rawPct    = songDur > 0 ? (totalClip / songDur) * 100 : 0;
    const displayPct = Math.min(rawPct, 100);
    const remaining = Math.max(songDur - totalClip, 0);
    const done      = rawPct >= 100;
    const over      = rawPct > 100;

    // Fill bar
    el.footageFill.style.width = displayPct + '%';
    el.footageFill.className   = 'footage-fill' + (over ? ' over' : done ? ' done' : '');

    // Percent label
    el.footagePct.textContent = Math.round(rawPct) + '%';
    el.footagePct.className   = 'footage-pct' + (over ? ' over' : done ? ' done' : '');

    // Stats
    el.footageAdded.textContent     = fmtSec(totalClip);
    el.footageTotal.textContent     = songDur > 0 ? fmtSec(songDur) : '—';
    el.footageRemaining.textContent = done ? '✓ FULL' : songDur > 0 ? fmtSec(remaining) : '—';
    el.footageRemaining.className   = done ? 'footage-remaining done' : 'footage-remaining';

    renderClipList(songDur);
    renderHyperFramesStrip();
}

function renderClipList(songDur) {
    el.clipList.innerHTML = '';

    for (let i = 0; i < state.clips.length; i++) {
        const clip    = state.clips[i];
        const clipPct = songDur > 0 ? Math.min((clip.duration / songDur) * 100, 100) : 0;

        const row = document.createElement('div');
        row.className = 'clip-row';
        row.innerHTML = `
            <div class="clip-name" title="${clip.name}">${clip.name}</div>
            <div class="clip-dur">${fmtSec(clip.duration)}</div>
            <div class="clip-bar"><div class="clip-bar-fill" style="width:${clipPct.toFixed(1)}%"></div></div>
            <button class="clip-remove" data-i="${i}">✕</button>
        `;
        el.clipList.appendChild(row);
    }

    el.clipList.querySelectorAll('.clip-remove').forEach((btn) => {
        btn.addEventListener('click', () => removeClip(parseInt(btn.dataset.i)));
    });
}

// ── Event Listeners ───────────────────────────────────────────────────────────

// Drag & drop
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop',     (e) => e.preventDefault());

el.dropZone.addEventListener('dragover',  (e) => { e.preventDefault(); el.dropZone.classList.add('drag-over'); });
el.dropZone.addEventListener('dragleave', ()  => el.dropZone.classList.remove('drag-over'));
el.dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    el.dropZone.classList.remove('drag-over');
    const file = e.dataTransfer.files[0];
    if (file) handleFile(file.path);
});
el.dropZone.addEventListener('click', async () => {
    const fp = await ipcRenderer.invoke('open-file');
    if (fp) handleFile(fp);
});
el.browseBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const fp = await ipcRenderer.invoke('open-file');
    if (fp) handleFile(fp);
});

// BPM controls
el.bpmInput.addEventListener('change', () => applyBPM(parseFloat(el.bpmInput.value)));
el.bpmInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyBPM(parseFloat(el.bpmInput.value));
});
el.redetectBtn.addEventListener('click', async () => {
    if (!state.audioBuffer) return;
    el.redetectBtn.textContent = '...';
    const bpm = await detectBPM(state.audioBuffer);
    el.redetectBtn.textContent = '↺';
    if (bpm) applyBPM(bpm);
    setStatus(null);
});

// Transcription
el.transcribeBtn.addEventListener('click', handleTranscribe);

// Manual lyrics
el.manualBtn.addEventListener('click',       () => el.manualModal.classList.remove('hidden'));
el.manualCancelBtn.addEventListener('click', () => el.manualModal.classList.add('hidden'));
el.manualApplyBtn.addEventListener('click',  () => {
    const text = el.lyricsInput.value.trim();
    if (text) distributeManualLyrics(text);
    el.manualModal.classList.add('hidden');
});
el.manualModal.addEventListener('click', (e) => {
    if (e.target === el.manualModal) el.manualModal.classList.add('hidden');
});

// Export
el.exportJson.addEventListener('click', handleExportJSON);
el.exportLrc.addEventListener('click',  handleExportLRC);

// Reset
el.resetBtn.addEventListener('click', resetApp);

// ── Footage Tracker Events ────────────────────────────────────────────────────

el.clipDrop.addEventListener('dragover', (e) => {
    e.preventDefault();
    el.clipDrop.classList.add('drag-over');
});
el.clipDrop.addEventListener('dragleave', () => el.clipDrop.classList.remove('drag-over'));
el.clipDrop.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    el.clipDrop.classList.remove('drag-over');
    const files = [...e.dataTransfer.files].map((f) => f.path).filter(Boolean);
    if (files.length) addClips(files);
});
el.clipDrop.addEventListener('click', async () => {
    const result = await ipcRenderer.invoke('open-clips');
    if (result && result.length) addClips(result);
});

el.footageClearBtn.addEventListener('click', clearClips);

// ── Boot ──────────────────────────────────────────────────────────────────────
initPython();

// ── Compositor ────────────────────────────────────────────────────────────────

const COMP_W = 640;
const COMP_H = 360;

const MAZE_MAP = [
    [1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1],
    [1,0,0,0,0,0,1,0,0,0,0,0,0,0,0,1],
    [1,0,1,1,0,0,1,0,1,1,1,0,1,0,1,1],
    [1,0,0,1,0,0,0,0,0,0,1,0,1,0,0,1],
    [1,0,0,1,1,1,1,0,1,0,1,0,0,0,0,1],
    [1,0,0,0,0,0,0,0,1,0,0,0,1,1,0,1],
    [1,1,1,0,1,1,1,1,1,0,1,0,0,1,0,1],
    [1,0,0,0,1,0,0,0,0,0,1,0,0,0,0,1],
    [1,0,1,1,1,0,1,1,0,1,1,1,1,0,1,1],
    [1,0,0,0,0,0,1,0,0,0,0,0,1,0,0,1],
    [1,1,0,1,0,1,1,0,1,1,0,0,0,0,0,1],
    [1,0,0,1,0,0,0,0,1,0,0,1,1,1,0,1],
    [1,0,1,1,1,1,0,0,1,0,1,0,0,1,0,1],
    [1,0,0,0,0,1,0,1,1,0,1,0,0,0,0,1],
    [1,0,1,0,0,0,0,0,0,0,0,0,1,1,0,1],
    [1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1],
];

const TERMINAL_LINES = [
    '$ ls -la /home/kelushael/beats/',
    'total 1337',
    'drwxr-xr-x  8 kelushael users  4096 Jun 19 03:47 .',
    '-rw-r--r--  1 kelushael users 38291 Jun 19 02:11 lit_in_real_life.mp3',
    '-rw-r--r--  1 kelushael users  4210 Jun 19 02:47 lit_grid.json',
    '-rw-r--r--  1 kelushael users  1023 Jun 19 02:47 lit.lrc',
    'drwxr-xr-x  3 kelushael users  4096 Jun 19 00:00 clips/',
    '$ cat lit.lrc | head -5',
    '[00:04.32] I\'m',
    '[00:04.80] lit',
    '[00:05.14] in',
    '[00:05.48] real',
    '[00:05.82] life',
    '$ ffprobe -v quiet -show_streams v:0 -of json clip01.mp4',
    '{"streams":[{"codec_name":"h264","width":1920,"height":1080,',
    '"r_frame_rate":"60/1","nb_frames":"7200"}]}',
    '$ ps aux | grep mvforge',
    'kelushael  3847  12.4 mvforge --no-sandbox',
    '$ top -bn1 | grep "Cpu"',
    '%Cpu(s): 11.2 us,  2.1 sy,  0.0 ni, 85.4 id',
    '$ df -h | grep -v tmpfs',
    '/dev/sda1       1.8T  847G  858G  50% /',
    '$ uptime',
    ' 03:47:22 up 2 days, 14:33,  load: 1.2, 0.8, 0.6',
    '$ _',
    '',
];

const MATRIX_CHARS = 'アイウエオカキクケコ0123456789ABCDEF!@#$%&|<>[]{}ハヒフヘホ';

const comp = {
    audioCtx:        null,
    audioSource:     null,
    startRealTime:   0,
    startOffset:     0,
    isPlaying:       false,
    playhead:        0,

    camStream:       null,
    camVideo:        document.createElement('video'),
    camActive:       false,
    chromaColor:     { r: 0, g: 204, b: 0 },
    chromaTol:       80,
    camOpacity:      1,

    userPhoto:       null,
    mouthImg:        null,
    padBgType:       'maze',
    photoScale:      60,
    bounceAmt:       10,
    mouthAmt:        8,

    fx: {
        negative:    true,
        strobe:      true,
        glitch:      true,
        filmPop:     true,
        scanlines:   true,
        kaleid:      false,
        candle:      true,
        sticker:     true,
    },
    chaos:           65,

    negFlash:        0,
    strobeOn:        false,
    filmPopOn:       0,
    glitchOn:        0,
    candleIntensity: 0,

    lastBeatIdx:     -1,
    lastMeasureIdx:  -1,
    beatPhase:       0,

    hyperFrames:     [],
    hfResolution:    'downbeat_whole',
    videoEls:        {},

    matrixCols:      [],
    termTimer:       0,
    termOffset:      0,

    maze: {
        posX:      1.5,
        posY:      1.5,
        angle:     0,
        fov:       Math.PI / 3,
        moveSpeed: 0.025,
    },

    stickerTick: 0,
    stickerPos: [
        { x: 0.08, y: 0.82, r: -8  },
        { x: 0.22, y: 0.87, r: 12  },
        { x: 0.58, y: 0.79, r: -5  },
        { x: 0.80, y: 0.85, r: 7   },
    ],

    rafId: null,
};

// ── Maze raycaster ────────────────────────────────────────────────────────────

function mazeCell(x, y) {
    const mx = Math.floor(x), my = Math.floor(y);
    if (mx < 0 || mx >= 16 || my < 0 || my >= 16) return 1;
    return MAZE_MAP[my][mx];
}

function updateMaze() {
    const m = comp.maze;
    const cos = Math.cos(m.angle), sin = Math.sin(m.angle);

    const wallAhead = mazeCell(m.posX + cos * 0.4, m.posY + sin * 0.4) > 0;

    if (!wallAhead) {
        const nx = m.posX + cos * m.moveSpeed;
        const ny = m.posY + sin * m.moveSpeed;
        if (mazeCell(nx, m.posY) === 0) m.posX = nx;
        if (mazeCell(m.posX, ny) === 0) m.posY = ny;
    } else {
        const right = m.angle + Math.PI / 2;
        const left  = m.angle - Math.PI / 2;
        const rOpen = mazeCell(m.posX + Math.cos(right)*0.5, m.posY + Math.sin(right)*0.5) === 0;
        const lOpen = mazeCell(m.posX + Math.cos(left) *0.5, m.posY + Math.sin(left) *0.5) === 0;

        if      (rOpen && !lOpen) m.angle += 0.05;
        else if (lOpen && !rOpen) m.angle -= 0.05;
        else if (rOpen && lOpen)  m.angle += (Math.random() < 0.5 ? 1 : -1) * 0.05;
        else                      m.angle += 0.05;
    }

    if (Math.random() < 0.015) m.angle += (Math.random() - 0.5) * 0.04;
}

function drawMazeBg(ctx) {
    ctx.fillStyle = '#050304';
    ctx.fillRect(0, 0, COMP_W, COMP_H / 2);
    ctx.fillStyle = '#0d0603';
    ctx.fillRect(0, COMP_H / 2, COMP_W, COMP_H / 2);

    updateMaze();

    const m = comp.maze;
    for (let col = 0; col < COMP_W; col++) {
        const rayAngle = m.angle - m.fov / 2 + (col / COMP_W) * m.fov;
        const rdx = Math.cos(rayAngle);
        const rdy = Math.sin(rayAngle);

        let mapX = Math.floor(m.posX);
        let mapY = Math.floor(m.posY);
        const dX = rdx === 0 ? 1e30 : Math.abs(1 / rdx);
        const dY = rdy === 0 ? 1e30 : Math.abs(1 / rdy);
        let sX, sY, stepX, stepY;

        if (rdx < 0) { stepX = -1; sX = (m.posX - mapX) * dX; }
        else          { stepX =  1; sX = (mapX + 1 - m.posX) * dX; }
        if (rdy < 0) { stepY = -1; sY = (m.posY - mapY) * dY; }
        else          { stepY =  1; sY = (mapY + 1 - m.posY) * dY; }

        let side = 0, hit = false;
        for (let i = 0; i < 32 && !hit; i++) {
            if (sX < sY) { sX += dX; mapX += stepX; side = 0; }
            else          { sY += dY; mapY += stepY; side = 1; }
            if (mazeCell(mapX, mapY) > 0) hit = true;
        }
        if (!hit) continue;

        const dist = side === 0
            ? (mapX - m.posX + (1 - stepX) / 2) / rdx
            : (mapY - m.posY + (1 - stepY) / 2) / rdy;

        const lineH = Math.min(COMP_H, Math.floor(COMP_H / (dist + 0.001)));
        const top   = Math.floor((COMP_H - lineH) / 2);
        const bright = Math.max(0, 1 - dist / 9);
        const dim    = side === 1 ? 0.6 : 1;

        const r = Math.floor(185 * bright * dim);
        const g = Math.floor(50  * bright * dim);
        const b = Math.floor(25  * bright * dim);

        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.fillRect(col, top, 1, lineH);
    }
}

// ── Matrix rain ───────────────────────────────────────────────────────────────

function initMatrix() {
    const cols = Math.floor(COMP_W / 10);
    comp.matrixCols = Array.from({ length: cols }, () => ({
        y:     Math.random() * COMP_H,
        speed: 1.5 + Math.random() * 3,
        chars: Array.from({ length: 24 }, () => MATRIX_CHARS[Math.floor(Math.random() * MATRIX_CHARS.length)]),
        tick:  0,
    }));
}

function drawMatrixBg(ctx) {
    ctx.fillStyle = 'rgba(0,0,0,0.18)';
    ctx.fillRect(0, 0, COMP_W, COMP_H);
    ctx.font = '9px monospace';

    for (let ci = 0; ci < comp.matrixCols.length; ci++) {
        const col = comp.matrixCols[ci];
        const x   = ci * 10;

        ctx.fillStyle = '#00ff41';
        ctx.fillText(col.chars[0], x, col.y);

        for (let j = 1; j < col.chars.length; j++) {
            const a = (1 - j / col.chars.length) * 0.85;
            ctx.fillStyle = `rgba(0,${Math.floor(200*a)},0,${a})`;
            ctx.fillText(col.chars[j] || '', x, col.y - j * 10);
        }

        col.y += col.speed;
        if (col.y > COMP_H + col.chars.length * 10) {
            col.y = -10;
            col.chars = Array.from({ length: 24 }, () => MATRIX_CHARS[Math.floor(Math.random() * MATRIX_CHARS.length)]);
        }

        col.tick++;
        if (col.tick > 4) {
            col.tick = 0;
            col.chars.shift();
            col.chars.push(MATRIX_CHARS[Math.floor(Math.random() * MATRIX_CHARS.length)]);
        }
    }
}

// ── Terminal BG ───────────────────────────────────────────────────────────────

function drawTerminalBg(ctx) {
    ctx.fillStyle = '#030508';
    ctx.fillRect(0, 0, COMP_W, COMP_H);

    ctx.fillStyle = '#16213e';
    ctx.fillRect(0, 0, COMP_W, 20);
    [['#e74c3c',12],['#f39c12',28],['#27ae60',44]].forEach(([c,x]) => {
        ctx.fillStyle = c;
        ctx.beginPath(); ctx.arc(x, 10, 5, 0, Math.PI*2); ctx.fill();
    });
    ctx.fillStyle = '#8899aa';
    ctx.font = '10px monospace';
    ctx.fillText('kelushael@arch: ~/beats — bash', 60, 14);

    ctx.font = '8.5px monospace';
    const visLines = Math.floor((COMP_H - 26) / 11);

    comp.termTimer++;
    if (comp.termTimer > 80) { comp.termTimer = 0; comp.termOffset++; }

    for (let i = 0; i < visLines; i++) {
        const idx  = (comp.termOffset + i) % TERMINAL_LINES.length;
        const line = TERMINAL_LINES[idx];
        ctx.fillStyle = line.startsWith('$') ? '#00d4ff'
            : line.includes('lit') || line.includes('real') ? '#ffd32a'
            : (line.includes('/') || line.includes(':')) ? '#55cc77'
            : '#445566';
        ctx.fillText(line, 6, 26 + i * 11, COMP_W - 12);
    }
}

// ── Hex dump BG ───────────────────────────────────────────────────────────────

function drawHexBg(ctx) {
    ctx.fillStyle = '#020202';
    ctx.fillRect(0, 0, COMP_W, COMP_H);
    ctx.font = '8px monospace';
    const rows = Math.floor(COMP_H / 10);
    const base = Math.floor(Date.now() / 500) * 16;

    for (let r = 0; r < rows; r++) {
        const addr = (base + r * 16) & 0xffffff;
        ctx.fillStyle = '#334';
        ctx.fillText(addr.toString(16).padStart(6,'0')+':', 2, 9 + r*10);
        let hex = '', asc = '';
        for (let b = 0; b < 16; b++) {
            const v = (addr + r * 16 + b) ^ 0xaa ^ (r * 13 + b * 7);
            hex += (v & 0xff).toString(16).padStart(2,'0') + ' ';
            asc += (v > 31 && v < 127) ? String.fromCharCode(v & 0x7f) : '.';
        }
        ctx.fillStyle = '#254525';
        ctx.fillText(hex, 50, 9 + r*10, COMP_W - 120);
        ctx.fillStyle = '#1a6633';
        ctx.fillText(asc, COMP_W - 68, 9 + r*10);
    }
}

// ── Pad BG dispatcher ─────────────────────────────────────────────────────────

function drawPadBg(ctx) {
    switch (comp.padBgType) {
        case 'maze':     drawMazeBg(ctx);     break;
        case 'matrix':   drawMatrixBg(ctx);   break;
        case 'terminal': drawTerminalBg(ctx); break;
        case 'hex':      drawHexBg(ctx);      break;
        default:
            ctx.fillStyle = '#040404';
            ctx.fillRect(0, 0, COMP_W, COMP_H);
    }
}

// ── Pad photo + mouth ─────────────────────────────────────────────────────────

function drawPadPhoto(ctx) {
    if (!comp.userPhoto) return;
    const ph   = comp.userPhoto;
    const w    = COMP_W * (comp.photoScale / 100);
    const h    = (ph.height / ph.width) * w;
    const x    = (COMP_W - w) / 2;
    const bounce = Math.abs(Math.sin(comp.beatPhase * Math.PI)) * comp.bounceAmt;
    const pulse  = 1 + Math.max(0, (1 - comp.beatPhase * 6)) * 0.04;
    const y    = COMP_H - h - 10 + bounce;

    ctx.save();
    ctx.globalAlpha = 0.92;
    ctx.translate(x + w/2, y + h/2);
    ctx.scale(pulse, pulse);
    ctx.drawImage(ph, -w/2, -h/2, w, h);
    ctx.restore();
}

function drawMouth(ctx) {
    if (!comp.mouthImg || !comp.userPhoto) return;
    const ph  = comp.userPhoto;
    const pw  = COMP_W * (comp.photoScale / 100);
    const pht = (ph.height / ph.width) * pw;
    const px  = (COMP_W - pw) / 2;
    const bounce = Math.abs(Math.sin(comp.beatPhase * Math.PI)) * comp.bounceAmt;
    const py  = COMP_H - pht - 10 + bounce;

    const mw = pw * 0.22;
    const mh = (comp.mouthImg.height / comp.mouthImg.width) * mw;
    const mx = px + pw * 0.5;
    const my = py + pht * 0.65;

    const openY = 0.8 + Math.abs(Math.sin(comp.beatPhase * Math.PI * 2)) * (comp.mouthAmt / 40);
    const jx = (Math.random() - 0.5) * 2;
    const jy = (Math.random() - 0.5) * 1.5;

    ctx.save();
    ctx.translate(mx + jx, my + jy);
    ctx.scale(1, openY);
    ctx.drawImage(comp.mouthImg, -mw/2, -mh/2, mw, mh);
    ctx.restore();
}

// ── Sticker stop motion ───────────────────────────────────────────────────────

const STICKER_DEFS = [
    { label: 'LIT', color: '#ffd700', bg: '#1a1400' },
    { label: '◈',   color: '#4e8ef7', bg: '#00081a' },
    { label: 'RAW', color: '#2ed573', bg: '#001408' },
    { label: 'OG',  color: '#ff4757', bg: '#1a0003' },
];

function drawStickers(ctx) {
    if (!comp.fx.sticker) return;
    comp.stickerTick++;

    for (let i = 0; i < STICKER_DEFS.length; i++) {
        const def = STICKER_DEFS[i];
        const pos = comp.stickerPos[i];

        if (comp.stickerTick % 8 === 0) {
            pos.x += (Math.random() - 0.5) * 0.007;
            pos.y += (Math.random() - 0.5) * 0.004;
            pos.r += (Math.random() - 0.5) * 1.5;
            pos.x = Math.max(0.01, Math.min(0.92, pos.x));
            pos.y = Math.max(0.68, Math.min(0.96, pos.y));
        }

        ctx.save();
        ctx.translate(pos.x * COMP_W, pos.y * COMP_H);
        ctx.rotate(pos.r * Math.PI / 180);

        ctx.fillStyle   = def.bg;
        ctx.strokeStyle = def.color;
        ctx.lineWidth   = 1.5;
        ctx.beginPath();
        ctx.roundRect(-20, -9, 40, 18, 3);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle    = def.color;
        ctx.font         = 'bold 9px monospace';
        ctx.textAlign    = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(def.label, 0, 0);
        ctx.restore();
    }
}

// ── Webcam / chroma key ───────────────────────────────────────────────────────

let _chromaCanvas = null, _chromaCtx = null;

function drawWebcam(ctx) {
    const vid = comp.camVideo;
    if (!comp.camActive || vid.readyState < 2) return;

    const VW = vid.videoWidth  || 640;
    const VH = vid.videoHeight || 480;

    if (!_chromaCanvas || _chromaCanvas.width !== VW || _chromaCanvas.height !== VH) {
        _chromaCanvas = new OffscreenCanvas(VW, VH);
        _chromaCtx    = _chromaCanvas.getContext('2d', { willReadFrequently: true });
    }

    _chromaCtx.drawImage(vid, 0, 0, VW, VH);
    const img  = _chromaCtx.getImageData(0, 0, VW, VH);
    const d    = img.data;
    const { r: kr, g: kg, b: kb } = comp.chromaColor;
    const tolSq = comp.chromaTol * comp.chromaTol;

    for (let i = 0; i < d.length; i += 4) {
        const dr = d[i]-kr, dg = d[i+1]-kg, db = d[i+2]-kb;
        if (dr*dr + dg*dg + db*db < tolSq) d[i+3] = 0;
    }
    _chromaCtx.putImageData(img, 0, 0);

    ctx.save();
    ctx.globalAlpha = comp.camOpacity;
    ctx.translate(COMP_W, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(_chromaCanvas, 0, 0, COMP_W, COMP_H);
    ctx.restore();
}

// ── Hyper frame clip playback ─────────────────────────────────────────────────

function getVideoEl(clipIdx) {
    if (!comp.videoEls[clipIdx]) {
        const vid = document.createElement('video');
        vid.muted   = true;
        vid.preload = 'auto';
        vid.loop    = true;
        vid.src     = 'file://' + state.clips[clipIdx].path.replace(/\\/g, '/');
        comp.videoEls[clipIdx] = vid;
    }
    return comp.videoEls[clipIdx];
}

function drawActiveClip(ctx) {
    if (!state.bpm || !state.duration || !comp.hyperFrames.length) return;

    const interval = state.grid[comp.hfResolution] || state.grid.downbeat_whole;
    const slotIdx  = Math.floor(comp.playhead / interval);
    if (slotIdx < 0 || slotIdx >= comp.hyperFrames.length) return;

    const clipIdx = comp.hyperFrames[slotIdx];
    if (clipIdx == null || !state.clips[clipIdx]) return;

    const vid        = getVideoEl(clipIdx);
    const clipOffset = comp.playhead - slotIdx * interval;

    if (comp.isPlaying) {
        if (vid.paused) { vid.currentTime = clipOffset; vid.play().catch(() => {}); }
        else if (Math.abs(vid.currentTime - clipOffset) > 0.4) vid.currentTime = clipOffset;
    } else {
        if (!vid.paused) vid.pause();
        if (Math.abs(vid.currentTime - clipOffset) > 0.06) vid.currentTime = clipOffset;
    }

    for (const [idx, v] of Object.entries(comp.videoEls)) {
        if (parseInt(idx) !== clipIdx && !v.paused) v.pause();
    }

    if (vid.readyState >= 2) ctx.drawImage(vid, 0, 0, COMP_W, COMP_H);
}

// ── Kaleidoscope ──────────────────────────────────────────────────────────────

const _kaleidOff = new OffscreenCanvas(COMP_W, COMP_H);
const _kaleidCtx = _kaleidOff.getContext('2d');

function applyKaleid(ctx) {
    if (!comp.fx.kaleid) return;
    _kaleidCtx.clearRect(0, 0, COMP_W, COMP_H);
    _kaleidCtx.drawImage(ctx.canvas, 0, 0);

    ctx.save();
    ctx.translate(COMP_W, 0); ctx.scale(-1, 1);
    ctx.globalAlpha = 0.5;
    ctx.drawImage(_kaleidOff, 0, 0);
    ctx.restore();

    ctx.save();
    ctx.translate(0, COMP_H); ctx.scale(1, -1);
    ctx.globalAlpha = 0.28;
    ctx.drawImage(_kaleidOff, 0, 0);
    ctx.restore();

    ctx.globalAlpha = 1;
}

// ── Effects pass ──────────────────────────────────────────────────────────────

function applyEffects(ctx) {
    const { fx, chaos } = comp;
    const cn = chaos / 100;

    if (fx.scanlines) {
        for (let y = 0; y < COMP_H; y += 2) {
            ctx.fillStyle = 'rgba(0,0,0,0.10)';
            ctx.fillRect(0, y, COMP_W, 1);
        }
    }

    if (comp.filmPopOn > 0 && fx.filmPop) {
        const a = comp.filmPopOn / 3;
        ctx.fillStyle = `rgba(255,248,210,${a * 0.45})`;
        ctx.fillRect(0, 0, COMP_W, COMP_H);

        if (Math.random() < 0.6) {
            const sx = Math.random() * COMP_W;
            ctx.strokeStyle = `rgba(255,255,255,${a * 0.7})`;
            ctx.lineWidth = 0.7 + Math.random() * 0.8;
            ctx.beginPath(); ctx.moveTo(sx, 0); ctx.lineTo(sx + (Math.random()-0.5)*5, COMP_H); ctx.stroke();
        }

        for (let i = 0; i < 7; i++) {
            ctx.fillStyle = `rgba(255,255,255,${0.3 + Math.random()*0.5})`;
            ctx.beginPath();
            ctx.arc(Math.random()*COMP_W, Math.random()*COMP_H, Math.random()*1.8+0.2, 0, Math.PI*2);
            ctx.fill();
        }
        comp.filmPopOn--;
    }

    if (comp.glitchOn > 0 && fx.glitch) {
        const slices = 2 + Math.floor(Math.random() * 4 * cn);
        for (let i = 0; i < slices; i++) {
            const sy = Math.random() * COMP_H;
            const sh = 3 + Math.random() * 18;
            const dx = (Math.random() - 0.5) * 42 * cn;
            ctx.drawImage(ctx.canvas, 0, sy, COMP_W, sh, dx, sy, COMP_W, sh);
        }
        if (Math.random() < 0.45 * cn) {
            ctx.save();
            ctx.globalAlpha = 0.22;
            ctx.globalCompositeOperation = 'screen';
            ctx.drawImage(ctx.canvas, -3, 0);
            ctx.restore();
        }
        comp.glitchOn--;
    }

    if (comp.strobeOn && fx.strobe) {
        ctx.fillStyle = `rgba(255,255,255,${0.55 + Math.random()*0.3})`;
        ctx.fillRect(0, 0, COMP_W, COMP_H);
        comp.strobeOn = false;
    }

    // Negative flash ×2 — active on frames where negFlash % 6 >= 3
    if (comp.negFlash > 0 && fx.negative) {
        if (comp.negFlash % 6 >= 3) {
            ctx.globalCompositeOperation = 'difference';
            ctx.fillStyle = 'white';
            ctx.fillRect(0, 0, COMP_W, COMP_H);
            ctx.globalCompositeOperation = 'source-over';
        }
        comp.negFlash--;
    }

    if (comp.candleIntensity > 0.01 && fx.candle) {
        const gx = COMP_W/2 + (Math.random()-0.5)*70;
        const gy = COMP_H*0.55 + (Math.random()-0.5)*40;
        const g  = ctx.createRadialGradient(gx, gy, 0, COMP_W/2, COMP_H/2, COMP_W*0.75);
        g.addColorStop(0,    `rgba(255,190,50,${comp.candleIntensity * 0.4})`);
        g.addColorStop(0.35, `rgba(255,80,0,${comp.candleIntensity * 0.15})`);
        g.addColorStop(1,    'rgba(0,0,0,0)');
        ctx.globalCompositeOperation = 'screen';
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, COMP_W, COMP_H);
        ctx.globalCompositeOperation = 'source-over';
        comp.candleIntensity *= 0.9;
    }
}

// ── Beat triggers ─────────────────────────────────────────────────────────────

function checkBeatTriggers() {
    if (!state.bpm || !state.grid) return;
    const { quarter_note: q, downbeat_whole: db } = state.grid;
    const cn = comp.chaos / 100;

    const beatIdx    = Math.floor(comp.playhead / q);
    const measureIdx = Math.floor(comp.playhead / db);

    if (beatIdx !== comp.lastBeatIdx) {
        comp.lastBeatIdx = beatIdx;
        if (comp.fx.glitch  && Math.random() < 0.28 * cn) comp.glitchOn  = 1 + Math.floor(Math.random()*2);
        if (comp.fx.filmPop && Math.random() < 0.10 * cn) comp.filmPopOn = 2;
    }

    if (measureIdx !== comp.lastMeasureIdx) {
        comp.lastMeasureIdx = measureIdx;
        if (comp.fx.negative) comp.negFlash = 12;
        if (comp.fx.strobe && Math.random() < 0.75 * cn) comp.strobeOn = true;
        if (comp.fx.glitch)  comp.glitchOn  = 2 + Math.floor(Math.random() * 3 * cn);
    }

    // Lyric triggers
    if (comp.fx.candle && state.lyricsGrid.length && comp.isPlaying) {
        for (const entry of state.lyricsGrid) {
            if (Math.abs(comp.playhead - entry.snapped_start) < q * 0.5) {
                const w = entry.word.toLowerCase().replace(/[^a-z]/g, '');
                if (w === 'lit' || w === 'real' || w === 'life') {
                    comp.candleIntensity = Math.min(1, comp.candleIntensity + 0.9);
                    if (comp.fx.strobe) comp.strobeOn = true;
                }
            }
        }
    }

    comp.beatPhase = (comp.playhead % q) / q;
}

// ── Main compositor render loop ───────────────────────────────────────────────

const compositorCanvas = document.getElementById('compositorCanvas');
const compositorCtx    = compositorCanvas ? compositorCanvas.getContext('2d') : null;

function renderFrame() {
    comp.rafId = requestAnimationFrame(renderFrame);

    if (comp.isPlaying && comp.audioCtx) {
        comp.playhead = comp.audioCtx.currentTime - comp.startRealTime + comp.startOffset;
        if (state.duration && comp.playhead >= state.duration) {
            comp.playhead = state.duration;
            stopPlayback();
        }
        updatePlayheadUI();
    }

    checkBeatTriggers();
    if (!compositorCtx) return;

    const ctx = compositorCtx;
    ctx.clearRect(0, 0, COMP_W, COMP_H);

    drawPadBg(ctx);
    drawActiveClip(ctx);
    applyKaleid(ctx);
    drawWebcam(ctx);
    drawPadPhoto(ctx);
    drawMouth(ctx);
    drawStickers(ctx);
    applyEffects(ctx);
}

// ── Playback ──────────────────────────────────────────────────────────────────

async function startPlayback() {
    if (!state.audioBuffer) return;

    const audioCtx = state.audioCtx || new AudioContext();
    state.audioCtx = audioCtx;
    comp.audioCtx  = audioCtx;

    if (comp.audioSource) { try { comp.audioSource.stop(); } catch {} comp.audioSource = null; }

    const src = audioCtx.createBufferSource();
    src.buffer = state.audioBuffer;
    src.connect(audioCtx.destination);
    src.start(0, comp.playhead);

    comp.audioSource    = src;
    comp.startRealTime  = audioCtx.currentTime;
    comp.startOffset    = comp.playhead;
    comp.isPlaying      = true;
    comp.lastBeatIdx    = -1;
    comp.lastMeasureIdx = -1;

    const btn = document.getElementById('playBtn');
    if (btn) btn.textContent = '⏸ pause';

    src.onended = () => { if (comp.isPlaying) stopPlayback(); };
}

function stopPlayback() {
    if (comp.audioSource) {
        try { comp.audioSource.stop(); } catch {}
        comp.audioSource = null;
    }
    comp.isPlaying = false;
    const btn = document.getElementById('playBtn');
    if (btn) btn.textContent = '▶ play';
    for (const v of Object.values(comp.videoEls)) { if (!v.paused) v.pause(); }
}

function updatePlayheadUI() {
    const dur    = state.duration || 1;
    const slider = document.getElementById('playheadSlider');
    const timeEl = document.getElementById('playheadTime');
    const t      = comp.playhead;

    if (slider && !slider.matches(':active')) slider.value = ((t / dur) * 1000).toFixed(1);
    if (timeEl) {
        const m = Math.floor(t / 60);
        const s = (t % 60).toFixed(3);
        timeEl.textContent = `${m}:${s.padStart(6,'0')}`;
    }
    highlightActiveSlot();
}

// ── Hyper frames ──────────────────────────────────────────────────────────────

function buildHyperFrames() {
    if (!state.bpm || !state.duration || !state.grid) return;
    const interval = state.grid[comp.hfResolution] || state.grid.downbeat_whole;
    const count    = Math.ceil(state.duration / interval);
    if (comp.hyperFrames.length !== count) {
        const old = comp.hyperFrames.slice();
        comp.hyperFrames = Array.from({ length: count }, (_, i) => old[i] ?? null);
    }
    renderHyperFramesStrip();
}

function changeHfResolution(newRes) {
    if (!state.grid || !state.grid[newRes]) return;
    const oldInterval = state.grid[comp.hfResolution] || state.grid.downbeat_whole;
    const oldFrames   = comp.hyperFrames.slice();
    comp.hfResolution = newRes;
    const newInterval = state.grid[newRes];
    const newCount    = Math.ceil((state.duration || 0) / newInterval);
    comp.hyperFrames  = Array.from({ length: newCount }, (_, i) => {
        const oldIdx = Math.floor((i * newInterval) / oldInterval);
        return oldFrames[oldIdx] ?? null;
    });
    document.querySelectorAll('.hf-res-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.res === newRes);
    });
    renderHyperFramesStrip();
}

function renderHyperFramesStrip() {
    const strip = document.getElementById('hyperFramesStrip');
    if (!strip) return;
    strip.innerHTML = '';

    const interval    = state.grid ? (state.grid[comp.hfResolution] || state.grid.downbeat_whole) : 2;
    const currentSlot = Math.floor(comp.playhead / interval);

    for (let i = 0; i < comp.hyperFrames.length; i++) {
        const clipIdx = comp.hyperFrames[i];
        const clip    = (clipIdx != null && state.clips[clipIdx]) ? state.clips[clipIdx] : null;

        const slot = document.createElement('div');
        slot.className  = 'hf-slot' + (clip ? ' has-clip' : '') + (i === currentSlot ? ' active' : '');
        slot.title      = clip ? clip.name : 'click to assign / right-click to clear';
        slot.dataset.slot = i;
        slot.innerHTML  = `
            <div class="hf-num">${i + 1}</div>
            <div class="hf-clip-name">${clip ? clip.name.replace(/\.[^.]+$/, '').slice(0,11) : '—'}</div>
            <div class="hf-beat-time">${fmtSec(i * interval)}</div>
        `;
        slot.addEventListener('click',       () => cycleSlotClip(i));
        slot.addEventListener('contextmenu', (e) => { e.preventDefault(); clearSlot(i); });
        strip.appendChild(slot);
    }

    const countEl = document.getElementById('hyperSlotCount');
    if (countEl) {
        const filled = comp.hyperFrames.filter(x => x != null).length;
        countEl.textContent = `· ${filled}/${comp.hyperFrames.length} filled`;
    }
}

function cycleSlotClip(i) {
    if (!state.clips.length) return;
    const cur = comp.hyperFrames[i];
    comp.hyperFrames[i] = cur == null ? 0 : (cur + 1) % state.clips.length;
    renderHyperFramesStrip();
}

function clearSlot(i) {
    comp.hyperFrames[i] = null;
    renderHyperFramesStrip();
}

function autoFillHyperFrames() {
    if (!state.clips.length || !comp.hyperFrames.length) return;
    comp.hyperFrames = comp.hyperFrames.map((_, i) => i % state.clips.length);
    renderHyperFramesStrip();
}

function clearAllHyperFrames() {
    comp.hyperFrames = comp.hyperFrames.map(() => null);
    renderHyperFramesStrip();
}

function highlightActiveSlot() {
    if (!state.grid) return;
    const interval = state.grid[comp.hfResolution] || state.grid.downbeat_whole;
    const idx = Math.floor(comp.playhead / interval);
    document.querySelectorAll('.hf-slot').forEach((el, i) => {
        el.classList.toggle('active', i === idx);
    });
}

// ── Image loading ─────────────────────────────────────────────────────────────

async function loadImgBitmap(fp) {
    const buf = fs.readFileSync(fp);
    return createImageBitmap(new Blob([buf]));
}

// ── Compositor event listeners ────────────────────────────────────────────────

document.getElementById('playBtn')?.addEventListener('click', () => {
    if (comp.isPlaying) stopPlayback(); else startPlayback();
});

document.getElementById('playheadSlider')?.addEventListener('input', (e) => {
    comp.playhead = (parseFloat(e.target.value) / 1000) * (state.duration || 0);
    if (!comp.isPlaying) updatePlayheadUI();
});

document.getElementById('webcamBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('webcamBtn');
    if (comp.camActive) {
        comp.camStream?.getTracks().forEach(t => t.stop());
        comp.camStream  = null;
        comp.camActive  = false;
        comp.camVideo.srcObject = null;
        if (btn) btn.textContent = '◉ cam off';
    } else {
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
            comp.camVideo.srcObject = stream;
            await comp.camVideo.play();
            comp.camStream = stream;
            comp.camActive = true;
            if (btn) btn.textContent = '◉ cam ON';
        } catch (err) {
            el.headerStatus.textContent = 'Webcam: ' + err.message;
        }
    }
});

document.getElementById('chromaColor')?.addEventListener('input', (e) => {
    const h = e.target.value;
    comp.chromaColor = { r: parseInt(h.slice(1,3),16), g: parseInt(h.slice(3,5),16), b: parseInt(h.slice(5,7),16) };
});

document.getElementById('chromaTol')?.addEventListener('input', (e) => {
    comp.chromaTol = parseInt(e.target.value);
    const v = document.getElementById('chromaTolVal'); if (v) v.textContent = e.target.value;
});

document.getElementById('camOpacity')?.addEventListener('input', (e) => {
    comp.camOpacity = parseInt(e.target.value) / 100;
    const v = document.getElementById('camOpacityVal'); if (v) v.textContent = e.target.value + '%';
});

document.getElementById('loadPhotoBtn')?.addEventListener('click', async () => {
    const fp = await ipcRenderer.invoke('open-image');
    if (fp) comp.userPhoto = await loadImgBitmap(fp);
});

document.getElementById('loadMouthBtn')?.addEventListener('click', async () => {
    const fp = await ipcRenderer.invoke('open-image');
    if (fp) comp.mouthImg = await loadImgBitmap(fp);
});

document.getElementById('padBgType')?.addEventListener('change', (e) => {
    comp.padBgType = e.target.value;
    if (e.target.value === 'matrix' && !comp.matrixCols.length) initMatrix();
});

document.getElementById('bounceAmt') ?.addEventListener('input', (e) => { comp.bounceAmt  = parseInt(e.target.value); });
document.getElementById('mouthAmt')  ?.addEventListener('input', (e) => { comp.mouthAmt   = parseInt(e.target.value); });
document.getElementById('photoScale')?.addEventListener('input', (e) => {
    comp.photoScale = parseInt(e.target.value);
    const v = document.getElementById('photoScaleVal'); if (v) v.textContent = e.target.value + '%';
});
document.getElementById('chaosLevel')?.addEventListener('input', (e) => {
    comp.chaos = parseInt(e.target.value);
    const v = document.getElementById('chaosVal'); if (v) v.textContent = e.target.value;
});

['negative','strobe','glitch','filmPop','scanlines','kaleid','candle','sticker'].forEach((name, i) => {
    const ids = ['fxNegative','fxStrobe','fxGlitch','fxFilmPop','fxScanlines','fxKaleid','fxCandle','fxSticker'];
    document.getElementById(ids[i])?.addEventListener('change', (e) => { comp.fx[name] = e.target.checked; });
});

document.getElementById('hfResBtns')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.hf-res-btn');
    if (btn) changeHfResolution(btn.dataset.res);
});

document.getElementById('hyperAutoFillBtn')  ?.addEventListener('click', autoFillHyperFrames);
document.getElementById('hyperClearFramesBtn')?.addEventListener('click', clearAllHyperFrames);

document.getElementById('captureFrameBtn')?.addEventListener('click', async () => {
    if (!compositorCanvas) return;
    const base64 = compositorCanvas.toDataURL('image/png').split(',')[1];
    const saved  = await ipcRenderer.invoke('save-image', { base64, defaultName: 'mvforge_frame.png' });
    if (saved) el.headerStatus.textContent = 'Frame: ' + path.basename(saved);
});

// ── Compositor boot ───────────────────────────────────────────────────────────

initMatrix();
renderFrame();
