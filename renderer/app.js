/**
 * Easy Stems' interface: one page, no build step, no framework.
 *
 * The heavy lifting — running the networks — happens in the main process,
 * reached through `window.easyStems` (see electron/preload.cjs). This file
 * decodes audio, keeps the app's state, and drives the DOM.
 */

const bridge = window.easyStems;
const el = id => document.getElementById(id);

/* ------------------------------------------------------------------ *
 * Stems
 * ------------------------------------------------------------------ */

const STEM_DEFS = {
  drums: { label: 'Drums', color: 'var(--drums)', icon: 'drum' },
  bass: { label: 'Bass', color: 'var(--bass)', icon: 'guitar' },
  guitar: { label: 'Guitar', color: 'var(--guitar)', icon: 'guitar' },
  piano: { label: 'Keys', color: 'var(--keys)', icon: 'piano' },
  vocals: { label: 'Vocals', color: 'var(--lead)', icon: 'mic' },
  lead_vocals: { label: 'Lead Vocals', color: 'var(--lead)', icon: 'mic-vocal' },
  backing_vocals: { label: 'Backing Vocals', color: 'var(--backing)', icon: 'users' },
  other: { label: 'Aux / Other', file: 'Aux', color: 'var(--aux)', icon: 'ellipsis' },
  instrumental: { label: 'Instrumental', color: 'var(--aux)', icon: 'music' },
};

/** The stems a song has, in the order they're shown, by how it was separated. */
function stemOrder(mode, split) {
  if (isQuick(mode)) return split ? ['lead_vocals', 'backing_vocals', 'instrumental'] : ['vocals', 'instrumental'];
  // Full and HD give the same six instruments; HD keeps them under their own tier on disk.
  return split
    ? ['drums', 'bass', 'guitar', 'piano', 'lead_vocals', 'backing_vocals', 'other']
    : ['drums', 'bass', 'guitar', 'piano', 'vocals', 'other'];
}
const WAVE_BUCKETS = 4096;
const SONG_BUCKETS = 8192;

/* ------------------------------------------------------------------ *
 * Settings, kept in the page's own storage
 * ------------------------------------------------------------------ */

const DEFAULT_SETTINGS = {
  sampleRate: 44100, bitDepth: 16, format: 'wav', kbps: 320, outputFolder: '', splitVocals: true, exportMode: 'stems',
  gpu: false, mode: 'full', hd: false, countIn: false, metronomeLevel: 0.7,
  reduceTransparency: matchMedia('(prefers-reduced-transparency: reduce)').matches,
};
const settings = { ...DEFAULT_SETTINGS };
try { Object.assign(settings, JSON.parse(localStorage.getItem('easy-stems.settings') || '{}')); } catch { /* defaults */ }
// An earlier build had HD as a third mode; it is a quality switch now.
if (settings.mode === 'hd') { settings.mode = 'full'; settings.hd = true; }

/** Glass panels unless the user asked for solid ones. */
const applyAppearance = () => document.documentElement.classList.toggle('glass', !settings.reduceTransparency);
applyAppearance();

/** What actually runs: the mode, in HD when the switch is on. */
const engineMode = () => (settings.hd ? (settings.mode === 'quick' ? 'quickhd' : 'hd') : settings.mode);
const isQuick = mode => mode === 'quick' || mode === 'quickhd';
const isHd = mode => mode === 'hd' || mode === 'quickhd';
function saveSettings() {
  try { localStorage.setItem('easy-stems.settings', JSON.stringify(settings)); } catch { /* nothing to do */ }
}

/* ------------------------------------------------------------------ *
 * State
 * ------------------------------------------------------------------ */

const state = {
  page: 'split',
  /** With a song open: looking at it ('song'), or back at the library ('home'). */
  view: 'song',
  /** The open song, or null. */
  song: null,
  /** [{ key, label, color, icon, on, gain (dB), buffer, wave }] — waves are { min, max, rms, clip } per bucket. */
  stems: [],
  /** A stem heard alone without touching the switches, or null. */
  audition: null,
  /** { label, sub, progress, cancellable } while something long runs. */
  working: null,
  error: '',
  library: [],
  batch: [],
  batchRunning: false,
  models: { modelReady: false, karaokeReady: false },
  contentFolder: '',
  /** Tempo, beats, key and chords for the open song, once worked out. */
  analysis: null,
  /** How the beat is counted against what was detected: ½, 1 or 2. */
  bpmFactor: 1,
  /** Loops kept for the open song: [{ id, name, a, b }]. */
  loops: [],
  /** From the main process: licensed or not, and how much trial is left. */
  license: { licensed: false, hasKey: false, keyTail: '', trial: { limit: 5, used: 0, remaining: 5 }, needsConnection: false },
};

const player = new Player();

/* ------------------------------------------------------------------ *
 * The page's worker: every loop over a whole song runs there, so the
 * window never freezes while stems load or files are written.
 * ------------------------------------------------------------------ */
const audioJobs = new Map();
let audioJobId = 0;
const audioWorker = new Worker('audio-worker.js');
audioWorker.onmessage = ({ data }) => {
  const job = audioJobs.get(data.id);
  if (!job) return;
  audioJobs.delete(data.id);
  if (data.error) job.reject(new Error(data.error)); else job.resolve(data.result);
};
function audioJob(type, payload, transfer = []) {
  audioJobId += 1;
  return new Promise((resolve, reject) => {
    audioJobs.set(audioJobId, { resolve, reject });
    audioWorker.postMessage({ id: audioJobId, type, ...payload }, transfer);
  });
}

/**
 * Encoding a stem is the slow part of an export, MP3 especially, and each
 * stem is its own job: a few workers take them side by side, one per spare
 * processor core, made the first time they are needed.
 */
const encodePool = { workers: [], busy: new Set(), queue: [], jobs: new Map(), id: 0 };
function encodeJob(payload, transfer) {
  if (!encodePool.workers.length) {
    const count = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
    for (let i = 0; i < count; i += 1) {
      const worker = new Worker('audio-worker.js');
      worker.onmessage = ({ data }) => {
        const job = encodePool.jobs.get(data.id);
        encodePool.jobs.delete(data.id);
        encodePool.busy.delete(worker);
        if (job) { if (data.error) job.reject(new Error(data.error)); else job.resolve(data.result); }
        pumpEncodes();
      };
      encodePool.workers.push(worker);
    }
  }
  return new Promise((resolve, reject) => {
    encodePool.queue.push({ payload, transfer, resolve, reject });
    pumpEncodes();
  });
}
function pumpEncodes() {
  for (const worker of encodePool.workers) {
    if (!encodePool.queue.length) return;
    if (encodePool.busy.has(worker)) continue;
    const { payload, transfer, resolve, reject } = encodePool.queue.shift();
    encodePool.id += 1;
    encodePool.jobs.set(encodePool.id, { resolve, reject });
    encodePool.busy.add(worker);
    worker.postMessage({ id: encodePool.id, type: 'encode', ...payload }, transfer);
  }
}

/** Listening (tempo, key, chords, MIDI) has its own worker, so it never holds up playback or export. */
const analysisJobs = new Map();
let analysisJobId = 0;
const analysisWorker = new Worker('analysis-worker.js');
analysisWorker.onmessage = ({ data }) => {
  const job = analysisJobs.get(data.id);
  if (!job) return;
  analysisJobs.delete(data.id);
  if (data.error) job.reject(new Error(data.error)); else job.resolve(data.result);
};
function analysisJob(type, payload, transfer = []) {
  analysisJobId += 1;
  return new Promise((resolve, reject) => {
    analysisJobs.set(analysisJobId, { resolve, reject });
    analysisWorker.postMessage({ id: analysisJobId, type, ...payload }, transfer);
  });
}

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function hydrateIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach(node => {
    if (node.dataset.hydrated) return;
    node.innerHTML = icon(node.dataset.icon, 20);
    node.dataset.hydrated = '1';
  });
}

let toastTimer = 0;
function toast(message, isError = false) {
  const node = el('toast');
  node.textContent = message;
  node.classList.toggle('error', isError);
  node.hidden = false;
  window.clearTimeout(toastTimer);
  // The studio's contract says 1.5 to 3 seconds; an error gets the long end
  // twice, because it has to be read, not just noticed.
  toastTimer = window.setTimeout(() => { node.hidden = true; }, isError ? 6000 : 3000);
}

/* ------------------------------------------------------------------ *
 * Dropdown: the product's own, never the OS control. A button that opens
 * a list; arrow keys move, Enter picks, Escape closes.
 * ------------------------------------------------------------------ */
const dropdowns = {};
function initDropdown(id, onChange) {
  const host = el(id);
  const options = JSON.parse(host.dataset.options);
  const dd = { value: options[0][0], options, onChange, host };
  host.innerHTML = `<button type="button" class="dropdown-btn" aria-haspopup="listbox" aria-expanded="false"><em></em>${icon('chevron-down', 16)}</button>
    <ul class="dropdown-list" role="listbox" hidden></ul>`;
  const button = host.querySelector('.dropdown-btn');
  const list = host.querySelector('.dropdown-list');
  if (host.getAttribute('aria-labelledby')) button.setAttribute('aria-labelledby', host.getAttribute('aria-labelledby'));
  const label = () => (options.find(([value]) => value === dd.value) || options[0])[1];
  const paint = () => {
    button.querySelector('em').textContent = label();
    list.innerHTML = options.map(([value, text]) => `<li role="option" data-value="${value}" aria-selected="${value === dd.value}">${text}</li>`).join('');
    list.querySelectorAll('li').forEach(item => item.addEventListener('click', () => choose(item.dataset.value)));
  };
  const close = () => { list.hidden = true; host.classList.remove('open'); button.setAttribute('aria-expanded', 'false'); };
  const open = () => { paint(); list.hidden = false; host.classList.add('open'); button.setAttribute('aria-expanded', 'true'); };
  const choose = value => { const changed = value !== dd.value; dd.value = value; paint(); close(); button.focus(); if (changed) onChange?.(value); };
  button.addEventListener('click', event => { event.stopPropagation(); list.hidden ? open() : close(); });
  button.addEventListener('keydown', event => {
    const index = options.findIndex(([value]) => value === dd.value);
    if (event.key === 'ArrowDown') { event.preventDefault(); choose(options[Math.min(options.length - 1, index + 1)][0]); }
    if (event.key === 'ArrowUp') { event.preventDefault(); choose(options[Math.max(0, index - 1)][0]); }
    if (event.key === 'Escape') close();
  });
  document.addEventListener('click', close);
  Object.defineProperty(dd, 'set', { value: value => { dd.value = String(value); paint(); } });
  paint();
  dropdowns[id] = dd;
  return dd;
}

const cleanError = error => (error && error.message ? error.message : String(error))
  .replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

const baseName = name => name.replace(/\.[^.]+$/, '');

/** Elapsed and progress for the stage under way, for a time estimate. */
const pace = { label: '', startedAt: 0, startProgress: 0, moved: false };
function setWorking(next) {
  if (next && next.label !== pace.label) {
    pace.label = next.label;
    pace.startedAt = Date.now();
    pace.startProgress = next.progress || 0;
    pace.moved = false;
  } else if (next && !pace.moved && (next.progress || 0) > pace.startProgress) {
    // The clock starts at the first real step: the first piece carries the
    // model's loading and would make every estimate after it far too long.
    pace.startedAt = Date.now();
    pace.startProgress = next.progress;
    pace.moved = true;
  }
  if (!next) pace.label = '';
  state.working = next;
  renderWork();
}

/** "about 4 min left", once enough of a stage has run to judge its speed. */
function timeLeft(working) {
  const done = working.progress - pace.startProgress;
  const elapsed = (Date.now() - pace.startedAt) / 1000;
  if (done < 0.04 || elapsed < 8) return '';
  const remaining = elapsed / done * (1 - working.progress);
  if (remaining < 45) return 'under a minute left';
  return `about ${Math.round(remaining / 60)} min left`;
}

/* ------------------------------------------------------------------ *
 * Pages
 * ------------------------------------------------------------------ */

function showPage(name) {
  if (name === 'export') {
    // Export belongs to the open song: the nav item opens its export window.
    if (state.song && state.stems.length) {
      showPage('split');
      if (state.view === 'home') backToSong();
      openExport();
    } else {
      toast('Open and separate a song first; then Export sends its stems wherever you like.');
    }
    return;
  }
  state.page = name;
  document.querySelectorAll('.page').forEach(page => { page.hidden = page.id !== `page-${name}`; });
  document.querySelectorAll('#nav button').forEach(button => button.classList.toggle('active', button.dataset.page === name));
  if (name === 'settings') void renderSettings();
}

/* ------------------------------------------------------------------ *
 * Opening a song
 * ------------------------------------------------------------------ */

async function openFile(file) {
  if (state.working) { toast('Wait for the current song to finish first.'); return; }
  closeSong(false);
  state.view = 'song';
  state.error = '';
  const name = baseName(file.name);
  try {
    const bytes = await file.arrayBuffer();
    // Decoding takes the buffer away, so the tag is read from a copy first.
    const cover = coverFromId3(bytes.slice(0, Math.min(bytes.byteLength, 8 * 1024 * 1024)));
    const decoded = await decodeFile(bytes);
    state.song = {
      name,
      path: bridge?.pathOf ? bridge.pathOf(file) : '',
      duration: decoded.duration,
      coverUrl: cover ? URL.createObjectURL(cover) : '',
      wave: emptyLevels(SONG_BUCKETS),
      songId: '',
      split: false,
      mode: engineMode(),
      buffer: decoded,
    };
    player.load(decoded);
    void buildSongWave([{ left: decoded.getChannelData(0), right: decoded.getChannelData(1 % decoded.numberOfChannels), gain: 1 }]);
    renderSong();
    await separateCurrent();
  } catch (error) {
    state.error = cleanError(error) || 'That file could not be read. Try an MP3, WAV, M4A or FLAC.';
    if (!state.song) el('intro-error').textContent = state.error;
    el('intro-error').hidden = Boolean(state.song) || !state.error;
    renderError();
  }
}

function closeSong(refresh = true) {
  player.unload();
  state.analysis = null;
  state.bpmFactor = 1;
  state.loops = [];
  state.restoredFor = '';
  state.analysedFor = '';
  renderPractice();
  renderAnalysis();
  if (state.song?.coverUrl) URL.revokeObjectURL(state.song.coverUrl);
  state.song = null;
  state.stems = [];
  state.audition = null;
  state.error = '';
  renderSong();
  renderStems();
  if (refresh) void refreshLibrary();
}

/** The network was trained on 44.1 kHz stereo and hears nothing else well. */
async function prepare44k(buffer) {
  const rendered = await resample(buffer, RATE);
  return [rendered.getChannelData(0).slice(), rendered.getChannelData(1).slice()];
}

/* ------------------------------------------------------------------ *
 * Separation
 * ------------------------------------------------------------------ */

/** Live progress from the engine, routed to whatever's showing it. */
let progressSink = null;
bridge?.onStemProgress?.(({ stage, fraction, info }) => {
  const labels = {
    download: ['Downloading the separation model…', 'About 272 MB, once only.'],
    'download-karaoke': ['Downloading the vocal model…', 'About 53 MB, once only.'],
    'download-quick': ['Downloading the quick model…', 'About 53 MB, once only.'],
    'download-hd': ['Downloading the HD model…', 'About 353 MB, once only.'],
    'download-hd-vocals': ['Downloading the HD vocal model…', 'About 880 MB, once only.'],
    'download-hd-karaoke': ['Downloading the HD karaoke model…', 'About 880 MB, once only.'],
    hd: ['Separating in HD…', 'BS-RoFormer: the cleanest split, several times slower.'],
    quickhd: ['Separating the vocals in HD…', 'Mel-Band RoFormer: vocals and instrumental.'],
    separate: ['Separating the instruments…', 'Drums, bass, guitar, keys, vocals and the rest.'],
    quick: ['Separating the vocals…', 'Quick mode: vocals and instrumental.'],
    split: ['Splitting the vocals…', 'Lifting the lead singer off the backing vocals.'],
  };
  const [label, base] = labels[stage] || ['Working…', ''];
  // The HD networks say where they are running and how fast, so a slow
  // run can be told apart from a slow machine.
  const where = info?.provider ? (info.provider === 'dml' ? 'Graphics card' : 'Processor') : '';
  const pace = info?.pace ? `${info.pace >= 1 ? info.pace.toFixed(1) : info.pace.toFixed(2)}× realtime` : '';
  const sub = [base, [where, pace].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
  progressSink?.({ stage, fraction, label, sub });
});

/** Fetch whichever networks a step needs and doesn't have yet. */
async function ensureModels({ demucs = false, karaoke = false, quick = false, hd = false, hdVocals = false, hdKaraoke = false }) {
  if (!bridge?.stemStatus) throw new Error('Separating instruments needs the installed desktop app.');
  const status = await bridge.stemStatus();
  state.models = status;
  if (demucs && !status.modelReady) await bridge.stemDownload();
  if (quick && !status.quickReady) await bridge.stemDownloadQuick();
  if (hd && !status.hdReady) await bridge.stemDownloadHd();
  if (hdVocals && !status.hdVocalsReady) await bridge.stemDownloadHdVocals();
  if (hdKaraoke && !status.hdKaraokeReady) await bridge.stemDownloadHdKaraoke();
  if (karaoke && !status.karaokeReady) await bridge.stemDownloadKaraoke();
  state.models = await bridge.stemStatus();
}

/**
 * Separate a decoded song — quickly into vocals and instrumental, or fully
 * into six instruments — splitting its vocals when asked to. Resolves with
 * the song's fingerprint, how it was separated and whether the split happened.
 */
/**
 * `onFirstPass(id, mode)` is awaited as soon as the instruments are on disk,
 * before the vocal split starts, so a caller can put the stems up and let
 * them play while the second pass runs.
 */
async function separateBuffer(buffer, onProgress, mode = engineMode(), onFirstPass = null) {
  progressSink = onProgress;
  try {
    const hdSplit = settings.hd;
    onProgress({ stage: 'prepare', fraction: 0, label: 'Getting ready…', sub: 'Checking the models are here.' });
    await ensureModels({
      demucs: mode === 'full', quick: mode === 'quick', hd: mode === 'hd', hdVocals: mode === 'quickhd',
      karaoke: settings.splitVocals && !hdSplit, hdKaraoke: settings.splitVocals && hdSplit,
    });
    const [left, right] = await prepare44k(buffer);
    const labels = {
      quick: ['Separating the vocals…', 'Quick mode: vocals and instrumental.'],
      quickhd: ['Separating the vocals in HD…', 'Mel-Band RoFormer: cleaner, several times slower.'],
      hd: ['Separating in HD…', 'BS-RoFormer: the cleanest split, several times slower. The stems play as soon as they are ready.'],
      full: ['Separating the instruments…', 'The first piece takes half a minute to warm up.'],
    };
    onProgress({ stage: mode === 'full' ? 'separate' : mode, fraction: 0, label: labels[mode][0], sub: labels[mode][1] });
    let result;
    try {
      result = await bridge.stemSeparate(left.buffer, right.buffer, mode);
    } catch (error) {
      if (/TRIAL_OVER/.test(cleanError(error))) {
        openActivate('trial');
        throw new Error('Your free trial is used up. Enter a licence key to keep separating songs; everything you have already split still plays and exports.');
      }
      throw error;
    }
    // A song already separated the full way is opened that way, whatever was asked.
    mode = ['quick', 'hd', 'quickhd'].includes(result.mode) ? result.mode : 'full';
    if (onFirstPass) await onFirstPass(result.id, mode);
    let split = false;
    if (settings.splitVocals) {
      try {
        onProgress({ stage: 'split', fraction: 0, label: 'Splitting the vocals…', sub: 'Lifting the lead singer off the backing vocals.' });
        await bridge.stemSplitVocals(result.id, isHd(mode) ? 'hd' : 'standard', hdSplit);
        split = true;
      } catch (error) {
        if (/cancel/i.test(cleanError(error))) throw error;
        toast(`The vocals couldn't be split (${cleanError(error)}). Showing them as one stem.`, true);
      }
    }
    return { id: result.id, split, mode };
  } finally {
    progressSink = null;
  }
}

async function separateCurrent() {
  const song = state.song;
  if (!song || !song.buffer) return;
  if (!bridge?.stemSeparate) {
    state.error = 'Separating instruments needs the installed desktop app.';
    renderError();
    return;
  }
  setWorking({ label: 'Getting ready…', sub: '', progress: 0, cancellable: true });
  try {
    // The instruments go up as soon as they exist; the vocals arrive as one
    // stem and are split in place when the second pass lands.
    let shown = false;
    const firstPass = async (id, mode) => {
      if (state.song !== song) return;
      song.songId = id;
      song.mode = mode;
      setWorking({ label: 'Opening the stems…', sub: '', progress: 1, cancellable: false });
      await loadStems(id, false, mode);
      shown = true;
      if (settings.splitVocals) toast('Stems are ready to play. Lead and backing vocals are being split in the background.');
    };
    const { id, split, mode } = await separateBuffer(song.buffer, ({ stage, fraction, label, sub }) => {
      if (state.song !== song) return;
      setWorking({ label, sub, progress: fraction, cancellable: ['separate', 'quick', 'hd', 'quickhd', 'split'].includes(stage) });
    }, song.mode, firstPass);
    if (state.song !== song) return;
    song.songId = id;
    song.split = split;
    song.mode = mode;
    if (split) await swapInVocalParts(id);
    else if (!shown) await loadStems(id, false, mode);
    if (state.song !== song) return;
    setWorking(null);
    void bridge.librarySave?.({ id, name: song.name, duration: song.duration, split, mode }).then(() => refreshLibrary());
  } catch (error) {
    if (state.song !== song) return;
    setWorking(null);
    state.error = cleanError(error) || 'Separation failed.';
    renderError();
  }
}

/** Read a song's stems back from the cache and put them in the mixer. */
async function loadStems(id, split, mode) {
  const order = stemOrder(mode, split);
  // Each stem is read from disk and unpacked in the worker; the main
  // thread's only share is copying the channels into an AudioBuffer.
  const tier = isHd(mode) ? 'hd' : 'standard';
  const stems = await Promise.all(order.map(async key => {
    const bytes = await bridge.stemRead(id, key, tier);
    const { left, right, wave, level } = await audioJob('decode', { bytes, waveBuckets: WAVE_BUCKETS }, [bytes]);
    return { key, ...STEM_DEFS[key], on: true, gain: 0, buffer: toAudioBuffer([left, right]), wave, level };
  }));
  state.stems = stems;
  markQuiet();
  state.audition = null;
  // The original song has done its job; the stems are what plays now.
  if (state.song) state.song.buffer = null;
  restoreSongState();
  buildStems();
  remix(true);
  void startAnalysis();
}

/**
 * A stem with next to nothing in it — the guitar of a song with no guitar —
 * is marked, so it reads as empty rather than as a fault.
 */
function markQuiet() {
  const loudest = Math.max(...state.stems.map(stem => stem.level?.rmsDb ?? -120));
  state.stems.forEach(stem => {
    const rmsDb = stem.level?.rmsDb ?? 0;
    stem.quiet = rmsDb < -50 || rmsDb < loudest - 32;
  });
}

/** One stem read from the cache into the mixer's shape. */
async function readStem(id, key, { on = true, gain = 0, tier = 'standard' } = {}) {
  const bytes = await bridge.stemRead(id, key, tier);
  const { left, right, wave, level } = await audioJob('decode', { bytes, waveBuckets: WAVE_BUCKETS }, [bytes]);
  return { key, ...STEM_DEFS[key], on, gain, buffer: toAudioBuffer([left, right]), wave, level };
}

/**
 * The vocals row becomes Lead Vocals and Backing Vocals, in place, with the
 * switch and level it had; the song keeps playing from where it is.
 */
async function swapInVocalParts(id) {
  const at = state.stems.findIndex(stem => stem.key === 'vocals');
  if (at < 0) { await loadStems(id, true, state.song?.mode); return; }
  const vocals = state.stems[at];
  const tier = isHd(state.song?.mode) ? 'hd' : 'standard';
  const parts = await Promise.all(['lead_vocals', 'backing_vocals'].map(key => readStem(id, key, { on: vocals.on, gain: vocals.gain, tier })));
  if (state.stems[at] !== vocals) return; // the song changed under us
  state.stems.splice(at, 1, ...parts);
  markQuiet();
  if (state.audition === 'vocals') state.audition = 'lead_vocals';
  // What was remembered for the lead and backing rows applies now they exist.
  const memory = songMemory(state.song?.songId);
  parts.forEach(stem => {
    if (memory.on && stem.key in memory.on) stem.on = memory.on[stem.key];
    if (memory.gain && stem.key in memory.gain) stem.gain = memory.gain[stem.key];
  });
  buildStems();
  remix(true);
}

/* ------------------------------------------------------------------ *
 * The mixer
 * ------------------------------------------------------------------ */

/** What's audible right now: an auditioned stem alone, else every stem that's on. */
function audibleStems() {
  if (state.audition) return state.stems.filter(stem => stem.key === state.audition);
  return state.stems.filter(stem => stem.on);
}

/** Mix stems at their levels, in the worker. Resolves with [left, right]. */
async function mixOf(stems) {
  const parts = stems.map(stem => {
    const [left, right] = channelsOf(stem.buffer);
    return { left, right, gain: dbToGain(stem.gain) };
  });
  const { left, right } = await audioJob('mix', { parts }, parts.flatMap(part => [part.left.buffer, part.right.buffer]));
  return [left, right];
}

/** What a stem contributes right now: its level, or nothing if it's out. */
function liveGain(stem) {
  const heard = state.audition ? stem.key === state.audition : stem.on;
  return heard ? dbToGain(stem.gain) : 0;
}

/**
 * Apply the switches and levels to the player. Every stem is always playing;
 * what changes is how loud each one is, so nothing ever stops or restarts.
 * `fresh` is for the stems having just arrived: they replace whatever was
 * playing (the original song, usually) without losing the place.
 */
function remix(fresh = false) {
  if (!state.stems.length) return;
  if (fresh) {
    player.setTracks(state.stems.map(stem => ({ id: stem.key, buffer: stem.buffer, gain: liveGain(stem) })));
  } else {
    player.setGains(Object.fromEntries(state.stems.map(stem => [stem.key, liveGain(stem)])));
  }
  if (state.song) {
    // The song's waveform follows the mix: the stems summed at their levels,
    // sample by sample, so it is the shape of what you hear.
    void buildSongWave(state.stems
      .map(stem => ({ left: stem.buffer.getChannelData(0), right: stem.buffer.getChannelData(1), gain: liveGain(stem) }))
      .filter(source => source.gain));
  }
}

/**
 * Read the song's waveform from its samples a slice at a time, a few
 * milliseconds per slice, so the window never stalls. A newer call (another
 * switch flipped mid-way) takes over and the older one is dropped.
 */
let songWaveJob = 0;
async function buildSongWave(sources) {
  const job = ++songWaveJob;
  const song = state.song;
  const wave = emptyLevels(SONG_BUCKETS);
  for (let from = 0; from < SONG_BUCKETS && sources.length;) {
    const started = performance.now();
    while (from < SONG_BUCKETS && performance.now() - started < 6) {
      const to = Math.min(SONG_BUCKETS, from + 64);
      levelsOfMix(sources, SONG_BUCKETS, wave, from, to);
      from = to;
    }
    await new Promise(resolve => setTimeout(resolve, 0));
    if (job !== songWaveJob || state.song !== song) return;
  }
  song.wave = wave;
  drawSongWave();
}

function toggleStem(key) {
  const stem = state.stems.find(item => item.key === key);
  stem.on = !stem.on;
  updateStems();
  remix();
  saveSongState();
}

function soloStem(key) {
  const alone = state.stems.every(stem => stem.on === (stem.key === key));
  state.stems.forEach(stem => { stem.on = alone ? true : stem.key === key; });
  updateStems();
  remix();
  saveSongState();
}

function auditionStem(key) {
  state.audition = state.audition === key ? null : key;
  updateStems();
  remix();
}

function setGain(key, db, commit) {
  const stem = state.stems.find(item => item.key === key);
  stem.gain = db;
  const row = el('stems').querySelector(`[data-stem="${key}"]`);
  if (row) row.querySelector('.gain-label').textContent = `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
  // Heard as the slider moves; the waveform only redrawn when it's let go.
  player.setTrackGain(key, liveGain(stem));
  if (commit) { remix(); saveSongState(); }
}

/* ------------------------------------------------------------------ *
 * Export
 * ------------------------------------------------------------------ */

/** A name for a mix, the way someone asking for it would say it. */
function mixLabel(stems) {
  const on = stems.filter(stem => stem.on);
  const off = stems.filter(stem => !stem.on);
  if (!off.length) return 'Full mix';
  if (on.length === 1) return `${on[0].label} only`;
  if (off.length === 1) return `No ${off[0].label}`;
  return on.map(stem => stem.label).join(' + ');
}

/**
 * Where a song's exports go: a folder of its own under the person's Easy
 * Stems content folder (Documents/Amanorsac Studio/Easy Stems), unless they
 * chose somewhere else in Settings.
 */
async function resolveOutputFolder(songName) {
  const root = settings.outputFolder || await bridge.contentFolder();
  return `${root}/${songName}`;
}

/** The file ending for the chosen format. */
const formatExt = () => (['wav', 'flac', 'mp3'].includes(settings.format) ? settings.format : 'wav');

/** "WAV 44.1 kHz, 24-bit", "MP3 320 kbps": what a file will be. */
function formatWords() {
  const rate = settings.sampleRate === 48000 ? '48' : '44.1';
  if (formatExt() === 'mp3') return `MP3 ${settings.kbps} kbps, ${rate} kHz`;
  return `${formatExt().toUpperCase()} ${rate} kHz, ${settings.bitDepth}-bit`;
}

/** Encode float stereo at the chosen format, rate and depth, on the encoding workers. */
async function encodeAt(channels) {
  let [left, right] = channels;
  if (settings.sampleRate !== RATE) {
    [left, right] = channelsOf(await resample(toAudioBuffer(channels), settings.sampleRate));
  }
  return encodeJob({ format: formatExt(), left, right, rate: settings.sampleRate, bits: settings.bitDepth, kbps: settings.kbps }, [left.buffer, right.buffer]);
}

/** What the export window says about practice: speed and key applied, a loop only. */
const exportChoices = { applyPractice: false, loopOnly: false };
function practiceForExport() {
  const changed = player.rate !== 1 || player.semitones !== 0;
  const loop = player.loop.b - player.loop.a > 0.05 ? player.loop : null;
  return {
    rate: exportChoices.applyPractice && changed ? player.rate : 1,
    semitones: exportChoices.applyPractice && changed ? player.semitones : 0,
    loop: exportChoices.loopOnly && loop ? { a: loop.a, b: loop.b } : null,
  };
}

/** A note for a file name: " (80%, +2)", " (1:02-1:30)". */
function practiceSuffix(practice) {
  const parts = [];
  if (practice.rate !== 1) parts.push(`${Math.round(practice.rate * 100)}%`);
  if (practice.semitones) parts.push(`${practice.semitones > 0 ? '+' : ''}${practice.semitones}`);
  // Colons aren't allowed in Windows file names: 1:02 is written 1m02s.
  const stamp = t => formatTime(t).replace(':', 'm') + 's';
  if (practice.loop) parts.push(`${stamp(practice.loop.a)}-${stamp(practice.loop.b)}`);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

/** Stems mixed at their levels, practised as asked: speed, key, a stretch of the song. */
async function renderExportAudio(stems, practice) {
  if (practice.rate === 1 && !practice.semitones && !practice.loop) return mixOf(stems);
  return renderPracticeAudio(stems.map(stem => ({ buffer: stem.buffer, gain: dbToGain(stem.gain) })), {
    rate: practice.rate, semitones: practice.semitones, from: practice.loop?.a ?? 0, to: practice.loop?.b ?? null,
  });
}

/**
 * @param overrideMode 'stems' or 'mix'; the export window's choice when left out
 * @param only a stem key: that stem alone ('stems'), or everything but it ('mix')
 * @param preset a ready-made mix to export as one file: { label, stems }
 */
async function exportNow(overrideMode, only, preset = null) {
  if (!state.song || !state.stems.length) return;
  const mode = preset ? 'mix' : overrideMode || settings.exportMode;
  const name = state.song.name;
  const ext = formatExt();
  const practice = practiceForExport();
  const suffix = practiceSuffix(practice);
  const files = [];
  closeExport();
  setWorking({ label: 'Exporting…', sub: 'Writing the files.', progress: 0, cancellable: false });
  try {
    const folder = await resolveOutputFolder(name);
    if (mode === 'stems') {
      const chosen = only ? state.stems.filter(stem => stem.key === only) : state.stems.filter(stem => stem.on);
      if (!chosen.length) throw new Error('Switch on at least one stem to export.');
      let done = 0;
      // Rendered one after another (each holds a whole song in memory), encoded side by side.
      const encodes = [];
      for (const stem of chosen) {
        setWorking({ label: 'Exporting…', sub: `${stem.label}: rendering`, progress: done / chosen.length, cancellable: false });
        const channels = await renderExportAudio([stem], practice);
        encodes.push(encodeAt(channels).then(bytes => {
          done += 1;
          setWorking({ label: 'Exporting…', sub: `${stem.label}: saved as ${ext.toUpperCase()}`, progress: done / chosen.length, cancellable: false });
          files.push({ name: `${name} - ${stem.file || stem.label}${suffix}.${ext}`, bytes });
        }));
      }
      await Promise.all(encodes);
    } else {
      const stems = preset ? preset.stems : only ? state.stems.map(stem => ({ ...stem, on: stem.key !== only })) : state.stems;
      const on = stems.filter(stem => stem.on);
      if (!on.length) throw new Error('Switch on at least one stem to export a mix.');
      setWorking({ label: 'Exporting…', sub: 'Mixing', progress: 0.2, cancellable: false });
      const channels = await renderExportAudio(on, practice);
      setWorking({ label: 'Exporting…', sub: `Encoding ${ext.toUpperCase()}`, progress: 0.6, cancellable: false });
      files.push({ name: `${name} - ${preset ? preset.label : mixLabel(stems)}${suffix}.${ext}`, bytes: await encodeAt(channels) });
    }
    const written = await bridge.writeFiles(folder, files);
    setWorking(null);
    toast(`Saved ${written.length} file${written.length === 1 ? '' : 's'} to ${folder}`);
    void bridge.reveal(written[0]);
  } catch (error) {
    setWorking(null);
    toast(cleanError(error) || 'Export failed.', true);
  }
}

/** Save one stem alone, wherever the person chooses. */
async function downloadStem(key) {
  const stem = state.stems.find(item => item.key === key);
  if (!stem || !state.song) return;
  try {
    const bytes = await encodeAt(await mixOf([stem]));
    await bridge.saveStem(bytes, `${state.song.name} - ${stem.file || stem.label}.${formatExt()}`);
  } catch (error) {
    toast(cleanError(error) || 'That stem could not be saved.', true);
  }
}

/** A vocal's tune or a bass line as a MIDI file, wherever the person chooses. */
async function exportMidi(key) {
  const stem = state.stems.find(item => item.key === key);
  if (!stem || !state.song) return;
  const kind = key === 'bass' ? 'bass' : 'melody';
  toast(kind === 'bass' ? 'Reading the bass line…' : 'Reading the melody…');
  try {
    const mono = downmix(stem.buffer.getChannelData(0), stem.buffer.getChannelData(1), 4);
    const bpm = currentBpm() || 120;
    const { count, bytes } = await analysisJob('midi', { mono, kind, bpm, name: `${state.song.name} - ${stem.label}` }, [mono.buffer]);
    if (!count) { toast(`No clear notes found in ${stem.label}.`, true); return; }
    const saved = await bridge.saveStem(bytes, `${state.song.name} - ${stem.label}.mid`);
    if (saved) toast(`Saved ${count} notes as MIDI.`);
  } catch (error) {
    toast(cleanError(error) || 'The MIDI could not be made.', true);
  }
}

/** The stem being dragged out of the window, so a drop back onto the app can be told apart from a new song. */
let stemDrag = null;

/** Drag a stem's icon out of the window: the operating system takes the WAV from there. */
function dragStem(key, event) {
  event.preventDefault();
  const stem = state.stems.find(item => item.key === key);
  if (!stem || !state.song?.songId || !bridge?.dragStem) return;
  const name = `${state.song.name} - ${stem.file || stem.label}.wav`;
  stemDrag = { name: name.replace(/[\\/:*?"<>|]/g, '_'), at: Date.now() };
  bridge.dragStem(state.song.songId, key, isHd(state.song.mode) ? 'hd' : 'standard', name);
}

/** True for a stem this app just handed out by dragging: its copy lives in the "Easy Stems drag" temp folder. */
function ownStemFile(file) {
  const where = bridge?.pathOf ? bridge.pathOf(file) : '';
  if (/[\\/]Easy Stems drag[\\/][^\\/]*$/i.test(where)) return true;
  return !!stemDrag && Date.now() - stemDrag.at < 10 * 60 * 1000 && file.name === stemDrag.name;
}

/** Dropped files, less any stem dragged out of this app and dropped straight back. */
function droppedFiles(files) {
  return [...(files || [])].filter(file => !ownStemFile(file));
}

/* ------------------------------------------------------------------ *
 * The export window
 * ------------------------------------------------------------------ */

function openExport() {
  if (!state.song || !state.stems.length) return;
  const changed = player.rate !== 1 || player.semitones !== 0;
  const hasLoop = player.loop.b - player.loop.a > 0.05;
  exportChoices.applyPractice = exportChoices.applyPractice && changed;
  exportChoices.loopOnly = exportChoices.loopOnly && hasLoop;
  el('export-dialog').hidden = false;
  renderExport();
  el('export-now').focus();
}
function closeExport() { el('export-dialog').hidden = true; }

const folderShown = () => settings.outputFolder || state.contentFolder || 'Documents / Amanorsac Studio / Easy Stems';
/* ------------------------------------------------------------------ *
 * Batch
 * ------------------------------------------------------------------ */

function addBatchFiles(files) {
  for (const file of files) {
    if (!(file.type.startsWith('audio/') || file.type.startsWith('video/') || /\.(mp3|wav|m4a|flac|ogg|aac|mp4|mov)$/i.test(file.name))) continue;
    state.batch.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      file, name: baseName(file.name), path: bridge?.pathOf ? bridge.pathOf(file) : '',
      status: 'queued', progress: 0, note: '',
    });
  }
  renderBatch();
}

async function runBatch() {
  if (state.batchRunning || state.working) return;
  if (!bridge?.stemSeparate) { toast('Batch processing needs the installed desktop app.', true); return; }
  state.batchRunning = true;
  renderBatch();
  for (const item of state.batch) {
    if (item.status !== 'queued') continue;
    item.status = 'working';
    item.note = 'Reading the file';
    renderBatch();
    try {
      const bytes = await item.file.arrayBuffer();
      const decoded = await decodeFile(bytes);
      const { id, split, mode } = await separateBuffer(decoded, ({ fraction, label }) => {
        item.progress = fraction;
        item.note = label;
        renderBatch();
      });
      item.note = 'Saving the stems';
      renderBatch();
      const folder = await resolveOutputFolder(item.name);
      const order = stemOrder(mode, split);
      const files = [];
      for (const key of order) {
        const raw = await bridge.stemRead(id, key, isHd(mode) ? 'hd' : 'standard');
        const { left, right } = await audioJob('decode', { bytes: raw, waveBuckets: 1, songBuckets: 1 }, [raw]);
        files.push({ name: `${item.name} - ${STEM_DEFS[key].file || STEM_DEFS[key].label}.${formatExt()}`, bytes: await encodeAt([left, right]) });
      }
      await bridge.writeFiles(folder, files);
      void bridge.librarySave?.({ id, name: item.name, duration: decoded.duration, split, mode });
      item.status = 'done';
      item.progress = 1;
      item.note = folder;
    } catch (error) {
      item.status = 'failed';
      item.note = cleanError(error) || 'Failed';
    }
    renderBatch();
  }
  state.batchRunning = false;
  renderBatch();
  void refreshLibrary();
  toast('Batch finished.');
}

/* ------------------------------------------------------------------ *
 * Library
 * ------------------------------------------------------------------ */

async function refreshLibrary() {
  if (!bridge?.libraryList) return;
  try {
    state.library = await bridge.libraryList();
    renderLibrary();
  } catch { /* whatever was already shown stays shown */ }
}

async function openFromLibrary(entry) {
  if (state.working) { toast('Wait for the current song to finish first.'); return; }
  closeSong(false);
  state.view = 'song';
  try {
    const cached = await bridge.stemCached(entry.id);
    if (!cached.complete && !cached.quick && !cached.hd && !cached.hdQuick) throw new Error("That song's stems are no longer on disk. Open the file again to separate it.");
    // The best on disk wins: HD six, Full six, HD vocals, Quick.
    const mode = cached.hd ? 'hd' : cached.complete ? 'full' : cached.hdQuick ? 'quickhd' : 'quick';
    let split = isHd(mode) ? cached.hdVocalsSplit : cached.vocalsSplit;
    state.song = {
      name: entry.name, path: '', duration: entry.duration, coverUrl: '', wave: emptyLevels(SONG_BUCKETS),
      songId: entry.id, split, mode, buffer: null,
    };
    renderSong();
    setWorking({ label: 'Opening the stems…', sub: '', progress: 0.5, cancellable: false });
    // A song separated before the vocal split existed can have it now.
    if (!split && settings.splitVocals && bridge.stemSplitVocals) {
      try {
        progressSink = ({ fraction, label, sub }) => setWorking({ label, sub, progress: fraction, cancellable: true });
        await ensureModels({ karaoke: true });
        await ensureModels({ karaoke: !settings.hd, hdKaraoke: settings.hd });
        await bridge.stemSplitVocals(entry.id, isHd(mode) ? 'hd' : 'standard', settings.hd);
        split = true;
        state.song.split = true;
        void bridge.librarySave?.({ ...entry, split: true });
      } catch (error) {
        toast(`The vocals couldn't be split (${cleanError(error)}). Showing them as one stem.`, true);
      } finally {
        progressSink = null;
      }
    }
    await loadStems(entry.id, split, mode);
    setWorking(null);
  } catch (error) {
    setWorking(null);
    closeSong(false);
    el('intro-error').textContent = cleanError(error);
    el('intro-error').hidden = false;
  }
}

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */

function renderError() {
  const node = el('song-error');
  node.textContent = state.error;
  node.hidden = !state.error || !state.song;
}

function renderWork() {
  const working = state.working;
  el('work-card').hidden = !working || !state.song;
  if (!working) return;
  el('work-label').textContent = working.label;
  const left = timeLeft(working);
  el('work-sub').textContent = [working.sub, left].filter(Boolean).join(' · ');
  el('work-pct').textContent = `${Math.round(working.progress * 100)}%`;
  el('work-bar').style.width = `${Math.round(working.progress * 100)}%`;
  el('cancel').hidden = !working.cancellable;
}

/** Home: the drop card and library, with the open song a click away. */
function goHome() {
  if (!state.song) return;
  state.view = 'home';
  renderSong();
  renderStemsVisibility();
  void refreshLibrary();
  el('page-split').parentElement.scrollTo({ top: 0 });
}

function backToSong() {
  state.view = 'song';
  renderSong();
  renderStemsVisibility();
}

function renderStemsVisibility() {
  const show = state.stems.length > 0 && state.view === 'song';
  el('stems-section').hidden = !show;
}

function renderSong() {
  const song = state.song;
  const showSong = Boolean(song) && state.view === 'song';
  el('page-split').classList.toggle('has-song', showSong);
  el('drop-card').hidden = showSong;
  el('song-card').hidden = !showSong;
  el('now-open').hidden = !(song && state.view === 'home');
  renderLicense();
  el('now-open-name').textContent = song?.name || '';
  el('intro-error').hidden = true;
  renderError();
  renderWork();
  miniBar();
  if (!song) return;
  el('song-name').textContent = song.name;
  el('song-name').title = song.name;
  const cover = el('cover');
  cover.innerHTML = song.coverUrl ? `<img src="${song.coverUrl}" alt="">` : icon('music', 44);
  drawSongWave();
}

function drawSongWave() {
  const canvas = el('song-wave');
  if (!state.song || !canvas.clientWidth) return;
  drawSongWaveform(canvas, el('song-wave-played'), state.song.wave);
}

/**
 * The stem rows are built once, when a song's stems arrive, and then
 * updated in place: a switch flipping is a class change on one row, not a
 * rebuild of seven rows and their waveforms.
 */
function renderStems() {
  if (state.stems.length) buildStems(); else clearStems();
}

function clearStems() {
  renderStemsVisibility();
  el('stems').innerHTML = '';
}

function buildStems() {
  if (!state.stems.length) { clearStems(); return; }
  renderStemsVisibility();

  const holder = el('stems');
  holder.innerHTML = state.stems.map(stem => {
    const soloed = state.stems.every(item => item.on === (item.key === stem.key));
    return `
      <div class="stem-row ${stem.on ? '' : 'off'} ${stem.quiet ? 'quiet' : ''}" data-stem="${stem.key}" style="--c:${stem.color}">
        <div class="stem-icon" data-icon="${stem.icon}" draggable="true" title="Drag ${stem.label} into your DAW or a folder"></div>
        <button class="stem-chevron" data-action="more" aria-label="More for ${stem.label}" data-icon="chevron-right"></button>
        <button class="switch ${stem.on ? 'on' : ''}" data-action="toggle" role="switch" aria-checked="${stem.on}" aria-label="${stem.label} in the mix"></button>
        <span class="stem-name"><span class="label">${stem.label}</span></span>
        <div class="stem-wave"><canvas></canvas><canvas class="wave-played"></canvas>${stem.quiet ? '<span class="quiet-tag" title="Next to nothing of this instrument was found in this song">Nearly silent</span>' : ''}</div>
        <span class="stem-divider"></span>
        <input class="gain" type="range" min="-24" max="12" step="0.5" value="${stem.gain}" aria-label="${stem.label} level" style="--fill:${((stem.gain + 24) / 36 * 100).toFixed(1)}%">
        <span class="gain-label">${stem.gain > 0 ? '+' : ''}${stem.gain.toFixed(1)} dB</span>
        <button class="solo ${soloed ? 'active' : ''}" data-action="solo" aria-pressed="${soloed}">Solo</button>
        <button class="sq ${state.audition === stem.key ? 'active' : ''}" data-action="audition" aria-label="Listen to ${stem.label} alone" title="Listen alone" data-icon="headphones"></button>
        <button class="sq" data-action="menu" aria-label="More options for ${stem.label}" data-icon="ellipsis"></button>
        <div class="stem-extra" hidden>
          <button class="ghost small" data-action="download"><span data-icon="download"></span>Save this stem</button>
          <button class="ghost small" data-action="export-only"><span data-icon="upload"></span>Export only this</button>
          <button class="ghost small" data-action="export-without"><span data-icon="scissors"></span>Export everything but this</button>
        </div>
      </div>`;
  }).join('');
  hydrateIcons(holder);
  drawStemWaves();

  holder.querySelectorAll('.stem-row').forEach(row => {
    const key = row.dataset.stem;
    row.querySelector('[data-action="toggle"]').addEventListener('click', () => toggleStem(key));
    row.querySelector('.stem-icon').addEventListener('dragstart', event => dragStem(key, event));
    row.querySelector('[data-action="solo"]').addEventListener('click', () => soloStem(key));
    row.querySelector('[data-action="audition"]').addEventListener('click', () => auditionStem(key));
    row.querySelector('[data-action="more"]').addEventListener('click', () => {
      const extra = row.querySelector('.stem-extra');
      extra.hidden = !extra.hidden;
      row.classList.toggle('open', !extra.hidden);
    });
    row.querySelector('[data-action="menu"]').addEventListener('click', event => openMenu(event.currentTarget, key));
    row.querySelector('[data-action="download"]').addEventListener('click', () => void downloadStem(key));
    row.querySelector('[data-action="export-only"]').addEventListener('click', () => void exportNow('stems', key));
    row.querySelector('[data-action="export-without"]').addEventListener('click', () => void exportNow('mix', key));
    const gain = row.querySelector('.gain');
    gain.addEventListener('input', () => {
      gain.style.setProperty('--fill', `${((Number(gain.value) + 24) / 36 * 100).toFixed(1)}%`);
      setGain(key, Number(gain.value), false);
    });
    gain.addEventListener('change', () => setGain(key, Number(gain.value), true));
  });

  renderExport();
}

function drawStemWaves() {
  // Every stem on the same true scale (full height is full scale), so a quiet
  // stem looks quiet next to the drums, as it would in a DAW.
  el('stems').querySelectorAll('.stem-row').forEach(row => {
    const stem = state.stems.find(item => item.key === row.dataset.stem);
    if (!stem) return;
    const [base, played] = row.querySelectorAll('.stem-wave canvas');
    drawStemWave(base, played, stem.wave, getComputedStyle(row).getPropertyValue('--c').trim() || '#fff');
  });
}

/** Switches, solo and audition states, levels: the rows brought up to date. */
function updateStems() {
  el('stems').querySelectorAll('.stem-row').forEach(row => {
    const stem = state.stems.find(item => item.key === row.dataset.stem);
    if (!stem) return;
    const soloed = state.stems.every(item => item.on === (item.key === stem.key));
    row.classList.toggle('off', !stem.on);
    const toggle = row.querySelector('[data-action="toggle"]');
    toggle.classList.toggle('on', stem.on);
    toggle.setAttribute('aria-checked', String(stem.on));
    const solo = row.querySelector('[data-action="solo"]');
    solo.classList.toggle('active', soloed);
    solo.setAttribute('aria-pressed', String(soloed));
    row.querySelector('[data-action="audition"]').classList.toggle('active', state.audition === stem.key);
    const gain = row.querySelector('.gain');
    if (Number(gain.value) !== stem.gain) {
      gain.value = String(stem.gain);
      gain.style.setProperty('--fill', `${((stem.gain + 24) / 36 * 100).toFixed(1)}%`);
    }
    row.querySelector('.gain-label').textContent = `${stem.gain > 0 ? '+' : ''}${stem.gain.toFixed(1)} dB`;
  });
  renderExport();
}

function openMenu(anchor, key) {
  const menu = el('menu');
  const stem = state.stems.find(item => item.key === key);
  menu.innerHTML = `
    <button data-do="download">${icon('download', 16)}Save this stem…</button>
    <button data-do="only">${icon('upload', 16)}Export only ${stem.label}</button>
    <button data-do="without">${icon('scissors', 16)}Export everything but ${stem.label}</button>
    ${['vocals', 'lead_vocals', 'backing_vocals'].includes(key) ? `<button data-do="midi">${icon('file-music', 16)}Save the melody as MIDI…</button>` : ''}
    ${key === 'bass' ? `<button data-do="midi">${icon('file-music', 16)}Save the bass line as MIDI…</button>` : ''}
    <button data-do="reset">${icon('refresh-cw', 16)}Reset level to 0 dB</button>`;
  const rect = anchor.getBoundingClientRect();
  menu.hidden = false;
  menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 8, rect.bottom + 6)}px`;
  menu.style.left = `${Math.max(8, rect.right - menu.offsetWidth)}px`;
  menu.querySelector('[data-do="download"]').onclick = () => { closeMenu(); void downloadStem(key); };
  menu.querySelector('[data-do="only"]').onclick = () => { closeMenu(); void exportNow('stems', key); };
  menu.querySelector('[data-do="without"]').onclick = () => { closeMenu(); void exportNow('mix', key); };
  menu.querySelector('[data-do="reset"]').onclick = () => { closeMenu(); setGain(key, 0, true); updateStems(); };
  const midi = menu.querySelector('[data-do="midi"]');
  if (midi) midi.onclick = () => { closeMenu(); void exportMidi(key); };
  window.setTimeout(() => document.addEventListener('click', closeMenu, { once: true }), 0);
}
function closeMenu() { el('menu').hidden = true; }

function renderExport() {
  dropdowns['export-rate']?.set(settings.sampleRate);
  dropdowns['export-bits']?.set(settings.bitDepth);
  dropdowns['export-format']?.set(formatExt());
  dropdowns['export-kbps']?.set(settings.kbps);
  dropdowns['settings-format']?.set(formatExt());
  const mp3 = formatExt() === 'mp3';
  el('field-bits').hidden = mp3;
  el('field-kbps').hidden = !mp3;
  el('export-folder-path').textContent = folderShown();
  el('export-folder-path').title = folderShown();
  el('export-folder-default').hidden = !settings.outputFolder;
  el('export-mode').querySelectorAll('button').forEach(button => button.classList.toggle('active', button.dataset.mode === settings.exportMode));
  const on = state.stems.filter(stem => stem.on).length;
  el('export-now-label').textContent = settings.exportMode === 'stems'
    ? `Export ${on} stem${on === 1 ? '' : 's'}`
    : 'Export the mix';
  el('export-now').disabled = on === 0;
  el('open-export-label').textContent = 'Export';
  // Practice: offered only when there is something to apply.
  const changed = player.rate !== 1 || player.semitones !== 0;
  const hasLoop = player.loop.b - player.loop.a > 0.05;
  el('export-practice').hidden = !changed && !hasLoop;
  el('export-apply-wrap').hidden = !changed;
  el('export-loop-wrap').hidden = !hasLoop;
  const shift = player.semitones ? `, ${player.semitones > 0 ? '+' : ''}${player.semitones} semitone${Math.abs(player.semitones) === 1 ? '' : 's'}` : '';
  el('export-apply-label').textContent = `Apply the practice speed and key (${Math.round(player.rate * 100)}%${shift})`;
  el('export-loop-label').textContent = `Only the loop (${formatTime(player.loop.a)} to ${formatTime(player.loop.b)})`;
  el('export-apply').classList.toggle('on', exportChoices.applyPractice);
  el('export-apply').setAttribute('aria-checked', String(exportChoices.applyPractice));
  el('export-loop').classList.toggle('on', exportChoices.loopOnly);
  el('export-loop').setAttribute('aria-checked', String(exportChoices.loopOnly));
  const what = settings.exportMode === 'stems'
    ? `${on} file${on === 1 ? '' : 's'}, one per stem that's switched on`
    : `one file: ${mixLabel(state.stems)}`;
  el('export-summary').textContent = state.stems.length ? `${what} · ${formatWords()}` : '';
  el('export-sub').textContent = state.song ? state.song.name : '';
  el('batch-folder-label').textContent = folderShown();
  renderBatchPlan();
}

/** The batch page says what a run will do, before anything is added. */
function renderBatchPlan() {
  const plan = el('batch-plan');
  if (!plan) return;
  const mode = settings.mode === 'quick' ? 'Quick: vocals + instrumental' : 'Full: six instruments';
  const items = [mode, settings.hd ? 'HD quality' : '', settings.splitVocals ? 'Lead + backing vocals split' : '', formatWords()].filter(Boolean);
  plan.innerHTML = items.map(item => `<span>${item}</span>`).join('');
}

function renderLibrary() {
  const entries = state.library;
  el('library').hidden = !entries.length;
  el('library-list').innerHTML = entries.map(entry => `
    <div class="library-item" data-id="${entry.id}">
      <span class="tile">${icon('music', 20)}</span>
      <button class="open"><b>${escapeHtml(entry.name)}</b><small>${formatTime(entry.duration)}</small></button>
      <span class="tag quick" ${isQuick(entry.mode) ? '' : 'hidden'}>Quick</span>
      <span class="tag hd" ${isHd(entry.mode) ? '' : 'hidden'}>HD</span>
      <span class="tag" ${entry.split ? '' : 'hidden'}>Lead + backing</span>
      <button class="forget" aria-label="Forget ${entry.name}" title="Forget">${icon('x', 16)}</button>
    </div>`).join('');
  el('library-list').querySelectorAll('.library-item').forEach(row => {
    const entry = entries.find(item => item.id === row.dataset.id);
    row.querySelector('.open').addEventListener('click', () => void openFromLibrary(entry));
    row.querySelector('.forget').addEventListener('click', async () => {
      state.library = await bridge.libraryDelete(entry.id);
      renderLibrary();
    });
  });
}

function renderBatch() {
  const list = el('batch-list');
  el('batch-empty').hidden = state.batch.length > 0;
  el('batch-start').disabled = state.batchRunning || !state.batch.some(item => item.status === 'queued');
  el('batch-start').innerHTML = state.batchRunning ? `${icon('refresh-cw', 16)}Running…` : `${icon('play', 16)}Start batch`;
  list.innerHTML = state.batch.map(item => `
    <div class="batch-item ${item.status}" data-id="${item.id}">
      <span class="tile">${icon('file-audio', 20)}</span>
      <div><b>${escapeHtml(item.name)}</b><small>${escapeHtml(item.note || (item.status === 'queued' ? 'Waiting' : ''))}</small></div>
      <div class="bar" ${item.status === 'working' ? '' : 'hidden'}><i style="width:${Math.round(item.progress * 100)}%"></i></div>
      <span class="state">${{ queued: 'Queued', working: `${Math.round(item.progress * 100)}%`, done: 'Done', failed: 'Failed' }[item.status]}</span>
      <button class="remove" aria-label="Remove" ${item.status === 'working' ? 'disabled' : ''}>${icon('x', 16)}</button>
    </div>`).join('');
  list.querySelectorAll('.batch-item').forEach(row => {
    row.querySelector('.remove').addEventListener('click', () => {
      state.batch = state.batch.filter(item => item.id !== row.dataset.id);
      renderBatch();
    });
  });
}

async function renderSettings() {
  void refreshLicense();
  el('settings-folder-label').textContent = folderShown();
  el('settings-folder-reset').hidden = !settings.outputFolder;
  dropdowns['settings-format']?.set(formatExt());
  dropdowns['settings-rate']?.set(settings.sampleRate);
  dropdowns['settings-bits']?.set(settings.bitDepth);
  el('settings-split').classList.toggle('on', settings.splitVocals);
  dropdowns['settings-mode']?.set(settings.mode);
  el('settings-hd').classList.toggle('on', settings.hd);
  el('settings-hd').setAttribute('aria-checked', String(settings.hd));
  el('settings-gpu').classList.toggle('on', settings.gpu);
  el('settings-gpu').setAttribute('aria-checked', String(settings.gpu));
  el('settings-transparency').classList.toggle('on', settings.reduceTransparency);
  el('settings-transparency').setAttribute('aria-checked', String(settings.reduceTransparency));
  el('settings-split').setAttribute('aria-checked', String(settings.splitVocals));
  if (!bridge?.stemStatus) return;
  try {
    const status = await bridge.stemStatus();
    state.models = status;
    const show = (id, ready) => {
      const node = el(id);
      node.textContent = ready ? 'Ready' : 'Not downloaded';
      node.classList.toggle('ok', ready);
    };
    el('setting-gpu').hidden = !status.gpuAvailable;
    show('model-demucs-status', status.modelReady);
    show('model-kara-status', status.karaokeReady);
    show('model-quick-status', status.quickReady);
    show('model-hd-status', status.hdReady);
    el('model-hd-get').hidden = status.hdReady;
    show('model-hdvocals-status', status.hdVocalsReady);
    el('model-hdvocals-get').hidden = status.hdVocalsReady;
    show('model-hdkara-status', status.hdKaraokeReady);
    el('model-hdkara-get').hidden = status.hdKaraokeReady;
    el('model-demucs-get').hidden = status.modelReady;
    el('model-kara-get').hidden = status.karaokeReady;
    el('model-quick-get').hidden = status.quickReady;
    const ready = [status.modelReady, status.karaokeReady, status.quickReady, status.hdReady, status.hdVocalsReady, status.hdKaraokeReady].filter(Boolean).length;
    el('models-count').textContent = `${ready} of 6 downloaded`;
    const size = await bridge.stemCacheSize();
    el('cache-size').textContent = size > 0
      ? `${(size / 1024 / 1024).toFixed(0)} MB of separated songs, kept so they open instantly.`
      : 'Nothing kept yet. Every song you split is kept so it opens instantly.';
  } catch { /* the page still works without the numbers */ }
}

/* ------------------------------------------------------------------ *
 * Licence and trial
 * ------------------------------------------------------------------ */

function licenseWords() {
  const lic = state.license;
  if (lic.licensed) return { title: 'Licensed', detail: `Key ending ${lic.keyTail}, on this computer.${lic.needsConnection ? ' Connect to the internet soon to refresh it.' : ''}` };
  if (lic.hasKey) return { title: 'Licence needs the internet', detail: `Key ending ${lic.keyTail} could not be refreshed. Connect and it will activate again.` };
  const { used, limit, remaining } = lic.trial;
  if (remaining === 0) return { title: 'Free trial used up', detail: `All ${limit} free songs separated. A key unlocks unlimited songs; what you've split already still plays and exports.` };
  return { title: 'Free trial', detail: `${remaining} of ${limit} free song${limit === 1 ? '' : 's'} left${used ? ` (${used} used)` : ''}. A key from amanorsac.studio unlocks unlimited songs on this computer.` };
}

function renderLicense() {
  const lic = state.license;
  const words = licenseWords();
  // Home screen bar.
  const bar = el('trial-bar');
  // Only where the next song gets dropped; never over an open song's mixer.
  bar.hidden = lic.licensed || (Boolean(state.song) && state.view === 'song');
  bar.classList.toggle('over', !lic.licensed && lic.trial.remaining === 0);
  el('trial-title').textContent = words.title;
  el('trial-sub').textContent = lic.licensed ? '' : (lic.trial.remaining === 0
    ? 'Enter a licence key to keep separating songs.'
    : `${lic.trial.remaining} of ${lic.trial.limit} free songs left, then a licence.`);
  el('trial-dots').innerHTML = Array.from({ length: lic.trial.limit }, (_, i) => `<i class="${i < lic.trial.used ? 'used' : ''}"></i>`).join('');
  // Settings card.
  el('licence-state').textContent = words.title;
  el('licence-detail').textContent = words.detail;
  el('licence-open').hidden = lic.licensed;
  el('licence-deactivate').hidden = !lic.hasKey;
  // About.
  el('about-licence').textContent = lic.licensed ? `Licensed · key ending ${lic.keyTail}` : words.title;
  el('about-licence-sub').textContent = lic.licensed
    ? 'Verified against the studio\'s licence server; nothing else is ever sent.'
    : words.detail;
}

async function refreshLicense() {
  if (!bridge?.licenseStatus) return;
  try { state.license = await bridge.licenseStatus(); } catch { /* keep what we have */ }
  renderLicense();
}

/** The key dialog; `why` is 'trial' when it opened because the trial ran out. */
function openActivate(why = '') {
  const modal = el('activate');
  el('activate-title').textContent = why === 'trial' ? 'Your free trial is used up' : 'Enter your licence key';
  el('activate-copy').textContent = why === 'trial'
    ? `That was your ${state.license.trial.limit} free songs. A licence unlocks unlimited songs on this computer; everything you have separated already still plays and exports.`
    : 'Your key is under My Apps on amanorsac.studio, and in Amanorsac Hub. One key covers two computers.';
  el('activate-error').hidden = true;
  el('activate-key').value = '';
  modal.hidden = false;
  el('activate-key').focus();
}
function closeActivate() { el('activate').hidden = true; }

async function activateNow() {
  const key = el('activate-key').value.trim().toUpperCase();
  const card = el('activate').querySelector('.modal-card');
  const errorBox = el('activate-error');
  errorBox.hidden = true;
  if (!/^[A-Z0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/.test(key)) {
    errorBox.textContent = 'A key looks like XXXX-XXXX-XXXX-XXXX: four blocks of four.';
    errorBox.hidden = false;
    return;
  }
  card.classList.add('busy');
  try {
    state.license = await bridge.licenseActivate(key);
    renderLicense();
    closeActivate();
    toast('Activated. Easy Stems is licensed on this computer.');
  } catch (error) {
    let info = { message: cleanError(error) };
    try { info = JSON.parse(cleanError(error)); } catch { /* plain text */ }
    const devices = (info.devices || []).map(d => d.device_name).filter(Boolean);
    errorBox.textContent = info.message + (devices.length ? ` Devices: ${devices.join(', ')}.` : '');
    errorBox.hidden = false;
  } finally {
    card.classList.remove('busy');
  }
}

async function deactivateNow() {
  try {
    state.license = await bridge.licenseDeactivate();
    renderLicense();
    toast('This computer was deactivated. The seat is free for another machine.');
  } catch (error) {
    let info = { message: cleanError(error) };
    try { info = JSON.parse(cleanError(error)); } catch { /* plain text */ }
    toast(info.message, true);
  }
}

/* ------------------------------------------------------------------ *
 * Remembering a song: its mix, its practice settings, its loops and what
 * was heard in it, kept on this computer under the song's fingerprint.
 * ------------------------------------------------------------------ */
const MEMORY_PREFIX = 'easy-stems.song.';
const MEMORY_INDEX = 'easy-stems.songs';

function songMemory(id) {
  if (!id) return {};
  try { return JSON.parse(localStorage.getItem(MEMORY_PREFIX + id) || '{}'); } catch { return {}; }
}

function writeSongMemory(id, patch) {
  if (!id) return;
  try {
    const next = { ...songMemory(id), ...patch, v: 1 };
    localStorage.setItem(MEMORY_PREFIX + id, JSON.stringify(next));
    // The most recent few hundred songs are kept; the oldest go first.
    let index = [];
    try { index = JSON.parse(localStorage.getItem(MEMORY_INDEX) || '[]'); } catch { index = []; }
    index = [id, ...index.filter(item => item !== id)];
    index.slice(300).forEach(old => localStorage.removeItem(MEMORY_PREFIX + old));
    localStorage.setItem(MEMORY_INDEX, JSON.stringify(index.slice(0, 300)));
  } catch { /* a full or blocked store only costs the memory */ }
}

let saveTimer = 0;
/** The open song's mix and practice settings, saved a moment after they stop changing. */
function saveSongState() {
  const id = state.song?.songId;
  if (!id) return;
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    writeSongMemory(id, {
      on: Object.fromEntries(state.stems.map(stem => [stem.key, stem.on])),
      gain: Object.fromEntries(state.stems.map(stem => [stem.key, stem.gain])),
      rate: player.rate,
      semitones: player.semitones,
      loop: player.loop,
      loops: state.loops,
      bpmFactor: state.bpmFactor,
    });
  }, 400);
}

/** Put the open song back the way it was left. Once per song. */
function restoreSongState() {
  const id = state.song?.songId;
  if (!id || state.restoredFor === id) return;
  state.restoredFor = id;
  const memory = songMemory(id);
  state.stems.forEach(stem => {
    if (memory.on && stem.key in memory.on) stem.on = memory.on[stem.key];
    if (memory.gain && stem.key in memory.gain) stem.gain = memory.gain[stem.key];
  });
  state.loops = Array.isArray(memory.loops) ? memory.loops : [];
  state.bpmFactor = [0.5, 1, 2].includes(memory.bpmFactor) ? memory.bpmFactor : 1;
  if (memory.loop && memory.loop.b - memory.loop.a > 0.05) player.setLoop(memory.loop.a, memory.loop.b, Boolean(memory.loop.on));
  if (memory.rate || memory.semitones) void player.setPractice({ rate: memory.rate || 1, semitones: memory.semitones || 0 });
  renderPractice();
}

/* ------------------------------------------------------------------ *
 * Listening: tempo, beats, key and chords, from the stems.
 * ------------------------------------------------------------------ */

/** The stems as the analysis wants them: mono, at a quarter of the rate. */
function analysisInput() {
  const mono = key => {
    const stem = state.stems.find(item => item.key === key);
    return stem ? downmix(stem.buffer.getChannelData(0), stem.buffer.getChannelData(1), 4) : null;
  };
  const drums = mono('drums');
  const instrumental = mono('instrumental');
  const harmonyParts = ['guitar', 'piano', 'other'].map(mono).filter(Boolean);
  const bass = mono('bass');
  const harmony = harmonyParts.length ? sumMono(bass ? harmonyParts : harmonyParts) : instrumental;
  const pulse = drums || instrumental || sumMono(state.stems.map(stem => mono(stem.key)));
  return { pulse, harmony: harmony || pulse, bass, duration: state.song.duration || player.duration };
}

async function startAnalysis() {
  const song = state.song;
  const id = song?.songId;
  if (!id || state.analysedFor === id) return;
  state.analysedFor = id;
  const memory = songMemory(id);
  if (memory.analysis?.version === 1) { applyAnalysis(memory.analysis); return; }
  el('analysis-chip').hidden = false;
  try {
    const input = analysisInput();
    const transfer = [input.pulse.buffer, input.harmony.buffer, input.bass?.buffer].filter((item, index, all) => item && all.indexOf(item) === index);
    const result = await analysisJob('analyse', input, transfer);
    if (state.song !== song) return;
    writeSongMemory(id, { analysis: result });
    applyAnalysis(result);
  } catch (error) {
    if (state.song === song) toast(`Couldn't work out the tempo and chords (${cleanError(error)}).`, true);
  } finally {
    if (state.song === song) el('analysis-chip').hidden = true;
  }
}

/** The tempo as counted: what was detected, halved or doubled if the person says so. */
function currentBpm() {
  return state.analysis ? state.analysis.bpm * state.bpmFactor : 0;
}

/** Which of every four beats starts a bar: the one where the chords most often change. */
function downbeatFromChords(beats, chords) {
  const scores = [0, 0, 0, 0];
  chords.forEach(chord => {
    if (chord.start <= 0.01) return;
    let nearest = -1;
    let best = 0.2;
    for (let i = 0; i < beats.length; i += 1) {
      const gap = Math.abs(beats[i] - chord.start);
      if (gap < best) { best = gap; nearest = i; }
    }
    if (nearest >= 0) scores[nearest % 4] += 1;
  });
  let phase = 0;
  for (let p = 1; p < 4; p += 1) if (scores[p] > scores[phase]) phase = p;
  return phase;
}

/** The beat grid at the counted tempo. */
function beatGrid() {
  const a = state.analysis;
  if (!a) return { beats: [], downbeat: 0 };
  if (state.bpmFactor === 1) return { beats: a.beats, downbeat: a.downbeat };
  let beats;
  if (state.bpmFactor === 2) {
    beats = [];
    a.beats.forEach((beat, i) => {
      beats.push(beat);
      if (i + 1 < a.beats.length) beats.push((beat + a.beats[i + 1]) / 2);
    });
  } else {
    // Every other beat: the half that more of the chord changes land on.
    const even = a.beats.filter((_, i) => i % 2 === 0);
    const odd = a.beats.filter((_, i) => i % 2 === 1);
    const hits = list => a.chords.filter(chord => list.some(beat => Math.abs(beat - chord.start) < 0.15)).length;
    beats = hits(odd) > hits(even) ? odd : even;
  }
  return { beats, downbeat: downbeatFromChords(beats, a.chords) };
}

function applyAnalysis(analysis) {
  state.analysis = analysis;
  const grid = beatGrid();
  player.setGrid(grid.beats, grid.downbeat, currentBpm());
  renderAnalysis();
}

/** The key and tempo chips, the bar lines and the chord lane. */
function renderAnalysis() {
  const a = state.analysis;
  el('key-chip').hidden = !a;
  el('bpm-chip').hidden = !a;
  if (!a) {
    el('chord-lane').hidden = true;
    el('chord-lane').innerHTML = '';
    el('bar-ticks').innerHTML = '';
    renderChordNow(true);
    return;
  }
  const semitones = player.semitones;
  el('key-chip-label').textContent = keyLabel(a.key, semitones);
  el('key-chip').classList.toggle('shifted', semitones !== 0);
  el('key-chip').title = semitones ? `Originally ${a.key.name}, moved ${semitones > 0 ? 'up' : 'down'} ${Math.abs(semitones)}` : 'The song\'s key, as heard';
  const bpm = currentBpm() * player.rate;
  el('bpm-chip-label').textContent = `${Math.round(bpm)} BPM`;
  el('bpm-chip').classList.toggle('shifted', player.rate !== 1);
  el('bpm-chip').title = player.rate !== 1 ? `${Math.round(currentBpm())} BPM at full speed` : 'The tempo, as heard';
  const duration = player.duration || state.song?.duration || 1;
  const pct = t => `${(t / duration * 100).toFixed(3)}%`;
  const grid = beatGrid();
  el('bar-ticks').innerHTML = grid.beats
    .filter((_, i) => (i - grid.downbeat) % 4 === 0)
    .map(beat => `<i style="left:${pct(beat)}"></i>`).join('');
  el('chord-lane').hidden = !a.chords.length;
  el('chord-lane').innerHTML = a.chords.map((chord, i) => {
    const label = chordLabel(chord, a.key, semitones);
    return `<span class="chord ${chord.root < 0 ? 'nc' : ''}" data-i="${i}" style="left:${pct(chord.start)};width:${pct(chord.end - chord.start)}" title="${label} · ${formatTime(chord.start)}">${label}</span>`;
  }).join('');
  shownChord = -2;
  renderChordNow(true);
}

/** The chord under the playhead, big, and the next one; the lane follows. */
let shownChord = -2;
function renderChordNow(force = false) {
  const a = state.analysis;
  if (!a || !a.chords.length) {
    el('chord-now-name').textContent = '—';
    el('chord-next').textContent = a ? '' : (state.song ? '' : '');
    shownChord = -2;
    return;
  }
  const at = player.position;
  let index = a.chords.findIndex(chord => at >= chord.start && at < chord.end);
  if (index < 0) index = a.chords.length - 1;
  if (index === shownChord && !force) return;
  shownChord = index;
  const now = a.chords[index];
  const next = a.chords.slice(index + 1).find(chord => chord.root >= 0);
  el('chord-now-name').textContent = chordLabel(now, a.key, player.semitones);
  el('chord-next').textContent = next ? `then ${chordLabel(next, a.key, player.semitones)}` : '';
  el('chord-lane').querySelectorAll('.chord.now').forEach(node => node.classList.remove('now'));
  el('chord-lane').querySelector(`[data-i="${index}"]`)?.classList.add('now');
}

/* ------------------------------------------------------------------ *
 * Practice: speed, key, loops, click.
 * ------------------------------------------------------------------ */

const KEY_RANGE = 6;

async function setSpeed(percent) {
  const rate = Math.max(50, Math.min(150, Math.round(percent / 5) * 5)) / 100;
  await player.setPractice({ rate });
  renderPractice();
  renderAnalysis();
  saveSongState();
}

async function setKey(semitones) {
  const next = Math.max(-KEY_RANGE, Math.min(KEY_RANGE, semitones));
  await player.setPractice({ semitones: next });
  renderPractice();
  renderAnalysis();
  saveSongState();
}

/** A loop by default: from the start of the bar being heard, four bars long; ten seconds without a beat grid. */
function defaultLoop() {
  const at = player.position;
  const grid = beatGrid();
  if (grid.beats.length > 8) {
    const start = player.barStartBefore(at);
    const startIndex = grid.beats.findIndex(beat => beat >= start - 0.02);
    const end = grid.beats[startIndex + 16] ?? player.duration;
    return { a: start, b: end };
  }
  return { a: at, b: Math.min(player.duration, at + 10) };
}

function toggleLoop() {
  if (!player.loaded) return;
  const { a, b, on } = player.loop;
  if (b - a > 0.05) player.setLoop(a, b, !on);
  else { const loop = defaultLoop(); player.setLoop(loop.a, loop.b, true); }
  renderPractice();
  saveSongState();
}

function keepLoop() {
  const { a, b } = player.loop;
  if (b - a <= 0.05) { toast('Drag across the waveform to choose a section first.'); return; }
  if (state.loops.some(loop => Math.abs(loop.a - a) < 0.01 && Math.abs(loop.b - b) < 0.01)) { toast('That loop is already kept.'); return; }
  const grid = beatGrid();
  const barOf = t => {
    const index = grid.beats.findIndex(beat => beat >= t - 0.05);
    return index < 0 ? 0 : Math.floor((index - grid.downbeat) / 4) + 1;
  };
  const name = grid.beats.length > 8 ? `Bars ${Math.max(1, barOf(a))}–${Math.max(1, barOf(b) - 1)}` : `${formatTime(a)}–${formatTime(b)}`;
  state.loops.push({ id: `${Date.now()}`, name, a, b });
  renderPractice();
  saveSongState();
  toast('Loop kept. Find it under the bookmark; double-click its name to rename it.');
}

function renderPractice() {
  const rate = player.rate;
  const speed = el('speed');
  if (document.activeElement !== speed) speed.value = String(Math.round(rate * 100));
  speed.style.setProperty('--fill', `${(rate * 100 - 50)}%`);
  el('speed-label').textContent = `${Math.round(rate * 100)}%`;
  el('speed-label').classList.toggle('changed', rate !== 1);
  el('key-label').textContent = player.semitones > 0 ? `+${player.semitones}` : String(player.semitones);
  el('key-label').classList.toggle('changed', player.semitones !== 0);
  const { a, b, on } = player.loop;
  const hasLoop = b - a > 0.05;
  el('loop-toggle').setAttribute('aria-pressed', String(on));
  el('loop-label').textContent = hasLoop ? `${formatTime(a)}–${formatTime(b)}` : 'Loop';
  el('click-toggle').setAttribute('aria-pressed', String(player.metronome));
  el('click-menu-btn').classList.toggle('lit', settings.countIn);
  // The loop on the waveform.
  const region = el('loop-region');
  region.hidden = !hasLoop;
  if (hasLoop && player.duration) {
    region.style.left = `${a / player.duration * 100}%`;
    region.style.width = `${(b - a) / player.duration * 100}%`;
    region.classList.toggle('off', !on);
  }
  el('loops-count').textContent = state.loops.length ? String(state.loops.length) : '';
  if (!el('export-dialog').hidden) renderExport();
}

/** Kept loops: keep the one set now, go to one, rename one (double-click), forget one. */
function openLoops(anchor) {
  const menu = el('menu');
  const { a, b, on } = player.loop;
  const hasLoop = b - a > 0.05;
  menu.innerHTML = `
    <button data-do="keep" ${hasLoop ? '' : 'disabled'}>${icon('bookmark-plus', 16)}Keep this loop<small>${hasLoop ? `${formatTime(a)}–${formatTime(b)}` : 'drag across the waveform first'}</small></button>
    ${state.loops.length ? '<div class="menu-head">Kept loops</div>' : ''}
    ${state.loops.map(loop => {
      const active = on && Math.abs(loop.a - a) < 0.01 && Math.abs(loop.b - b) < 0.01;
      return `<div class="mix-item loop-row ${active ? 'active' : ''}" data-id="${loop.id}">
        <button class="use">${icon('repeat', 16)}<span class="name">${escapeHtml(loop.name)}</span><small>${formatTime(loop.a)}–${formatTime(loop.b)}</small></button>
        <button class="mix-export forget" title="Forget this loop" aria-label="Forget ${escapeHtml(loop.name)}">${icon('x', 16)}</button>
      </div>`;
    }).join('')}`;
  const rect = anchor.getBoundingClientRect();
  menu.hidden = false;
  menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 8, rect.bottom + 6)}px`;
  menu.style.left = `${Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, rect.left))}px`;
  menu.querySelector('[data-do="keep"]').addEventListener('click', () => { closeMenu(); keepLoop(); });
  menu.querySelectorAll('.loop-row').forEach(row => {
    const loop = state.loops.find(item => item.id === row.dataset.id);
    const name = row.querySelector('.name');
    row.querySelector('.use').addEventListener('click', event => {
      if (name.isContentEditable) { event.stopPropagation(); return; }
      closeMenu();
      player.setLoop(loop.a, loop.b, true);
      renderPractice();
      saveSongState();
    });
    row.querySelector('.use').addEventListener('dblclick', event => {
      event.stopPropagation();
      name.contentEditable = 'true';
      name.focus();
      document.getSelection()?.selectAllChildren(name);
    });
    const finish = () => {
      if (!name.isContentEditable) return;
      name.contentEditable = 'false';
      loop.name = name.textContent.trim().slice(0, 40) || loop.name;
      name.textContent = loop.name;
      saveSongState();
    };
    name.addEventListener('blur', finish);
    name.addEventListener('click', event => { if (name.isContentEditable) event.stopPropagation(); });
    name.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); finish(); }
      if (event.key === 'Escape') { name.textContent = loop.name; finish(); }
      event.stopPropagation();
    });
    row.querySelector('.forget').addEventListener('click', event => {
      event.stopPropagation();
      state.loops = state.loops.filter(item => item !== loop);
      row.remove();
      renderPractice();
      saveSongState();
    });
  });
  // Clicks inside the menu (renaming, forgetting) keep it open; anywhere else closes it.
  const outside = event => { if (!menu.contains(event.target)) { closeMenu(); document.removeEventListener('mousedown', outside); } };
  window.setTimeout(() => document.addEventListener('mousedown', outside), 0);
}

const escapeHtml = text => String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

/* ------------------------------------------------------------------ *
 * Ready-made mixes
 * ------------------------------------------------------------------ */

const VOCALS = ['vocals', 'lead_vocals', 'backing_vocals'];
const MIXES = [
  { id: 'karaoke', label: 'Karaoke', hint: 'No lead vocal', heard: stem => stem.key !== 'lead_vocals' && stem.key !== 'vocals', needs: ['lead_vocals', 'vocals'] },
  { id: 'instrumental', label: 'Instrumental', hint: 'No vocals at all', heard: stem => !VOCALS.includes(stem.key), needs: VOCALS },
  { id: 'acapella', label: 'A cappella', hint: 'Vocals only', heard: stem => VOCALS.includes(stem.key), needs: VOCALS },
  { id: 'drumless', label: 'No drums', hint: 'Play along on drums', heard: stem => stem.key !== 'drums', needs: ['drums'] },
  { id: 'bassless', label: 'No bass', hint: 'Play along on bass', heard: stem => stem.key !== 'bass', needs: ['bass'] },
  { id: 'guitarless', label: 'No guitar', hint: 'Play along on guitar', heard: stem => stem.key !== 'guitar', needs: ['guitar'] },
  { id: 'keysless', label: 'No keys', hint: 'Play along on keys', heard: stem => stem.key !== 'piano', needs: ['piano'] },
  { id: 'rhythm', label: 'Drums + bass', hint: 'The rhythm section', heard: stem => stem.key === 'drums' || stem.key === 'bass', needs: ['drums'] },
  { id: 'everything', label: 'Everything', hint: 'All stems on', heard: () => true, needs: [] },
];

function availableMixes() {
  const keys = state.stems.map(stem => stem.key);
  return MIXES.filter(mix => !mix.needs.length || mix.needs.some(key => keys.includes(key)));
}

function applyMix(mix) {
  state.stems.forEach(stem => { stem.on = mix.heard(stem); });
  state.audition = null;
  updateStems();
  remix();
  saveSongState();
}

function openMixes(anchor) {
  const menu = el('menu');
  const mixes = availableMixes();
  menu.innerHTML = `<div class="menu-head">Listen to</div>${mixes.map(mix => `
    <div class="mix-item">
      <button data-apply="${mix.id}">${icon('sliders-horizontal', 16)}${mix.label}<small>${mix.hint}</small></button>
      ${mix.id === 'everything' ? '' : `<button class="mix-export" data-export="${mix.id}" title="Export ${mix.label} as one ${formatExt().toUpperCase()} file">${icon('upload', 16)}</button>`}
    </div>`).join('')}`;
  const rect = anchor.getBoundingClientRect();
  menu.hidden = false;
  menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 8, rect.bottom + 6)}px`;
  menu.style.left = `${Math.max(8, rect.right - menu.offsetWidth)}px`;
  menu.querySelectorAll('[data-apply]').forEach(button => button.addEventListener('click', () => {
    closeMenu();
    applyMix(MIXES.find(mix => mix.id === button.dataset.apply));
  }));
  menu.querySelectorAll('[data-export]').forEach(button => button.addEventListener('click', () => {
    closeMenu();
    const mix = MIXES.find(item => item.id === button.dataset.export);
    void exportNow('mix', null, { label: mix.label, stems: state.stems.map(stem => ({ ...stem, on: mix.heard(stem) })) });
  }));
  window.setTimeout(() => document.addEventListener('click', closeMenu, { once: true }), 0);
}

/* ------------------------------------------------------------------ *
 * The waveform: click to jump, drag to loop, drag a loop's edge to move it.
 * ------------------------------------------------------------------ */

/** The nearest beat, when the beats are known and Alt isn't held. */
function snapToBeat(t, event) {
  const { beats } = beatGrid();
  if (!beats.length || event?.altKey) return t;
  let best = t;
  let gap = Infinity;
  for (const beat of beats) { const d = Math.abs(beat - t); if (d < gap) { gap = d; best = beat; } }
  return gap < 0.6 ? best : t;
}

function wireWaveform() {
  const wrap = el('song-wave-wrap');
  let drag = null;
  const timeAt = event => {
    const rect = wrap.getBoundingClientRect();
    return Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * player.duration;
  };
  wrap.addEventListener('mousedown', event => {
    if (event.button !== 0 || !player.loaded) return;
    const edge = event.target.dataset?.edge;
    drag = { x: event.clientX, start: timeAt(event), edge, moved: Boolean(edge) };
    event.preventDefault();
  });
  window.addEventListener('mousemove', event => {
    if (!drag) return;
    if (!drag.moved && Math.abs(event.clientX - drag.x) < 5) return;
    drag.moved = true;
    wrap.classList.add('dragging');
    const t = snapToBeat(timeAt(event), event);
    let { a, b } = player.loop;
    if (drag.edge === 'a') a = t;
    else if (drag.edge === 'b') b = t;
    else { a = snapToBeat(drag.start, event); b = t; }
    drag.a = Math.min(a, b);
    drag.b = Math.max(a, b);
    // Shown as it's drawn; applied when it's let go.
    const region = el('loop-region');
    region.hidden = false;
    region.classList.remove('off');
    region.style.left = `${drag.a / player.duration * 100}%`;
    region.style.width = `${(drag.b - drag.a) / player.duration * 100}%`;
  });
  window.addEventListener('mouseup', event => {
    if (!drag) return;
    const done = drag;
    drag = null;
    wrap.classList.remove('dragging');
    if (done.moved && done.b - done.a > 0.2) {
      player.setLoop(done.a, done.b, true);
      renderPractice();
      saveSongState();
    } else if (!done.moved) {
      player.seek(timeAt(event));
    } else renderPractice();
  });
  el('chord-lane').addEventListener('click', event => {
    const chord = state.analysis?.chords[Number(event.target.dataset?.i)];
    if (chord) player.seek(chord.start);
  });
}

/* ------------------------------------------------------------------ *
 * Transport
 * ------------------------------------------------------------------ */

/**
 * The play buttons' icons are only touched when the state actually changes.
 * Rebuilding them on every tick swapped the element under the pointer
 * between press and release, and a click whose press and release land on
 * different elements is no click at all — the button felt like it was
 * ignoring every other press.
 */
let shownPlaying = null;
function renderPlayButtons() {
  if (shownPlaying === player.playing) return;
  shownPlaying = player.playing;
  const label = player.playing ? 'Pause' : 'Play';
  const playBtn = el('play-pause');
  playBtn.innerHTML = icon(player.playing ? 'pause' : 'play', 26);
  playBtn.setAttribute('aria-label', label);
  el('mini-play').innerHTML = icon(player.playing ? 'pause' : 'play', 20);
  el('mini-play').setAttribute('aria-label', label);
}

/** Everything that changes on a state change: buttons, length, name. */
function renderTransport() {
  renderPlayButtons();
  el('seek').max = String(player.duration || 1);
  el('mini-seek').max = String(player.duration || 1);
  el('mini-name').textContent = state.song?.name || '';
  renderPlayhead();
}

/** Only what moves while the song plays. */
let shownSecond = -1;
function renderPlayhead() {
  const position = Math.min(player.position, player.duration);
  const fraction = player.duration ? position / player.duration : 0;
  const seek = el('seek');
  if (document.activeElement !== seek) seek.value = String(position);
  seek.style.setProperty('--fill', `${fraction * 100}%`);
  el('playhead').style.left = `${fraction * 100}%`;
  // The played part of every waveform, and the line through the stem rows.
  document.documentElement.style.setProperty('--play', `${fraction * 100}%`);
  const miniSeek = el('mini-seek');
  if (document.activeElement !== miniSeek) miniSeek.value = String(position);
  miniSeek.style.setProperty('--fill', `${fraction * 100}%`);
  // The clock text only changes once a second; the DOM is left alone between.
  const second = Math.floor(position) * 100000 + Math.floor(player.duration);
  if (second !== shownSecond) {
    shownSecond = second;
    const text = `${formatTime(position)} / ${formatTime(player.duration)}`;
    el('time').textContent = text;
    el('song-time-top').textContent = text;
    el('mini-time').textContent = text;
  }
}
player.subscribe(renderTransport);
// A loop left by seeking past its end, a stop: the practice row follows the player.
let shownLoopKey = '';
player.subscribe(() => {
  const key = `${player.loop.on}|${player.loop.a}|${player.loop.b}`;
  if (key !== shownLoopKey) { shownLoopKey = key; renderPractice(); }
  renderChordNow(true);
});
// The playhead moves on the display's own clock while the song plays, and
// not at all while it doesn't.
(function tick() {
  if (state.song && player.playing) { renderPlayhead(); renderChordNow(); }
  requestAnimationFrame(tick);
})();

/* ------------------------------------------------------------------ *
 * Wiring
 * ------------------------------------------------------------------ */

hydrateIcons();

document.querySelectorAll('[data-page]').forEach(button => button.addEventListener('click', () => {
  // "Split Song" while already looking at a song takes you back to the start.
  if (button.dataset.page === 'split' && state.page === 'split' && state.song && state.view === 'song') { goHome(); return; }
  showPage(button.dataset.page);
}));
el('go-home').addEventListener('click', goHome);
el('back-to-song').addEventListener('click', backToSong);
el('now-open').querySelector('.tile').addEventListener('click', backToSong);
el('head-settings').addEventListener('click', () => showPage('settings'));

const fileInput = el('file-input');
const onFiles = files => {
  const list = [...files];
  const file = list.find(item => item.type.startsWith('audio/') || item.type.startsWith('video/')) || list[0];
  if (file) void openFile(file);
};
el('choose-file').addEventListener('click', () => fileInput.click());
el('open-song').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => { onFiles(fileInput.files); fileInput.value = ''; });

const dropZone = el('drop-zone');
dropZone.addEventListener('dragover', event => { event.preventDefault(); dropZone.classList.add('drag-over'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
dropZone.addEventListener('drop', event => { event.preventDefault(); dropZone.classList.remove('drag-over'); onFiles(droppedFiles(event.dataTransfer.files)); });
// Dropping anywhere on the song page while a song is open replaces it.
el('page-split').addEventListener('dragover', event => event.preventDefault());
el('page-split').addEventListener('drop', event => { event.preventDefault(); if (state.song) onFiles(droppedFiles(event.dataTransfer.files)); });

el('play-pause').addEventListener('click', () => (player.playing ? player.pause() : player.play()));
el('stop').addEventListener('click', () => player.stop());
el('skip-back').addEventListener('click', () => player.seek(player.position - 10));
el('skip-fwd').addEventListener('click', () => player.seek(player.position + 10));
el('seek').addEventListener('input', () => player.seek(Number(el('seek').value)));
el('mini-play').addEventListener('click', () => (player.playing ? player.pause() : player.play()));
el('mini-back').addEventListener('click', () => player.seek(player.position - 10));
el('mini-fwd').addEventListener('click', () => player.seek(player.position + 10));
el('mini-seek').addEventListener('input', () => player.seek(Number(el('mini-seek').value)));
// The bar appears only once the song card itself has scrolled out of view.
let songCardVisible = true;
// Nothing scrolls any more, so the compact bar never needs to appear.
function miniBar() { el('mini-transport').hidden = true; }
new IntersectionObserver(entries => { songCardVisible = entries[0].isIntersecting; miniBar(); }, { root: el('page-split').parentElement, threshold: 0 })
  .observe(el('song-card'));
player.subscribe(miniBar);
wireWaveform();
const volume = el('volume');
const applyVolume = () => {
  player.setVolume(Number(volume.value));
  volume.style.setProperty('--fill', `${Number(volume.value) * 100}%`);
  el('vol-label').textContent = `${Math.round(Number(volume.value) * 100)}%`;
};
volume.addEventListener('input', applyVolume);
applyVolume();
el('cancel').addEventListener('click', () => bridge?.stemCancel?.());
window.addEventListener('resize', () => { drawSongWave(); drawStemWaves(); });
new ResizeObserver(() => drawStemWaves()).observe(el('stems'));

document.addEventListener('keydown', event => {
  const typing = ['INPUT', 'SELECT', 'TEXTAREA'].includes(event.target.tagName);
  if (event.code === 'Space' && !typing && state.song) {
    event.preventDefault();
    if (player.playing) player.pause(); else player.play();
  }
  if (typing || !state.song || !state.stems.length || event.ctrlKey || event.metaKey || event.altKey) return;
  if (!el('export-dialog').hidden || !el('activate').hidden) return;
  if (event.key === 'l' || event.key === 'L') toggleLoop();
  else if (event.key === 'c' || event.key === 'C') el('click-toggle').click();
  else if (event.key === '[') void setSpeed(player.rate * 100 - 5);
  else if (event.key === ']') void setSpeed(player.rate * 100 + 5);
  else if (event.key === '-') void setKey(player.semitones - 1);
  else if (event.key === '=' || event.key === '+') void setKey(player.semitones + 1);
});

el('select-all').addEventListener('click', () => {
  state.stems.forEach(stem => { stem.on = true; });
  state.audition = null;
  updateStems();
  remix();
  saveSongState();
});
el('mixes-btn').addEventListener('click', event => { event.stopPropagation(); openMixes(event.currentTarget); });
el('open-export').addEventListener('click', openExport);

// Practice.
el('speed').addEventListener('input', () => {
  el('speed-label').textContent = `${el('speed').value}%`;
  el('speed').style.setProperty('--fill', `${Number(el('speed').value) - 50}%`);
});
el('speed').addEventListener('change', () => void setSpeed(Number(el('speed').value)));
el('speed-down').addEventListener('click', () => void setSpeed(player.rate * 100 - 5));
el('speed-up').addEventListener('click', () => void setSpeed(player.rate * 100 + 5));
el('key-down').addEventListener('click', () => void setKey(player.semitones - 1));
el('key-up').addEventListener('click', () => void setKey(player.semitones + 1));
el('loop-toggle').addEventListener('click', toggleLoop);
el('loops-btn').addEventListener('click', event => { event.stopPropagation(); openLoops(event.currentTarget); });
el('click-toggle').addEventListener('click', () => {
  if (!state.analysis) { toast(state.song ? 'Still listening for the beat; the click is ready in a moment.' : 'Open a song first.'); return; }
  player.setMetronome(!player.metronome);
  renderPractice();
});
el('click-menu-btn').addEventListener('click', event => { event.stopPropagation(); openClickMenu(event.currentTarget); });

/** Count-in on or off, and how loud the click is. */
function openClickMenu(anchor) {
  const menu = el('menu');
  menu.innerHTML = `
    <button data-do="countin" role="menuitemcheckbox" aria-checked="${settings.countIn}">${icon(settings.countIn ? 'check' : 'timer', 16)}Count-in<small>a bar of clicks before playing</small></button>
    <div class="menu-head">Click volume</div>
    <div class="menu-range"><input type="range" id="click-level" min="0" max="1" step="0.05" value="${settings.metronomeLevel}" aria-label="Click volume" style="--fill:${settings.metronomeLevel * 100}%"></div>`;
  const rect = anchor.getBoundingClientRect();
  menu.hidden = false;
  menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 8, rect.bottom + 6)}px`;
  menu.style.left = `${Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, rect.right - menu.offsetWidth))}px`;
  menu.querySelector('[data-do="countin"]').addEventListener('click', () => {
    settings.countIn = !settings.countIn;
    saveSettings();
    player.countInBars = settings.countIn ? 1 : 0;
    closeMenu();
    renderPractice();
    toast(settings.countIn ? (state.analysis ? 'Count-in on: a bar of clicks before the song plays.' : 'Count-in on; it starts working once the beat is found.') : 'Count-in off.');
  });
  const level = menu.querySelector('#click-level');
  level.addEventListener('input', () => {
    settings.metronomeLevel = Number(level.value);
    level.style.setProperty('--fill', `${settings.metronomeLevel * 100}%`);
    player.setMetronomeLevel(settings.metronomeLevel);
    saveSettings();
  });
  const outside = event => { if (!menu.contains(event.target)) { closeMenu(); document.removeEventListener('mousedown', outside); } };
  window.setTimeout(() => document.addEventListener('mousedown', outside), 0);
}
player.countInBars = settings.countIn ? 1 : 0;
player.setMetronomeLevel(settings.metronomeLevel);
el('practice-reset').addEventListener('click', async () => {
  await player.setPractice({ rate: 1, semitones: 0 });
  player.setLoop(player.loop.a, player.loop.b, false);
  renderPractice();
  renderAnalysis();
  saveSongState();
});
const setBpmFactor = factor => {
  if (!state.analysis) return;
  const next = Math.max(0.5, Math.min(2, state.bpmFactor * factor));
  if (next === state.bpmFactor) return;
  state.bpmFactor = next;
  applyAnalysis(state.analysis);
  saveSongState();
};
el('bpm-half').addEventListener('click', () => setBpmFactor(0.5));
el('bpm-double').addEventListener('click', () => setBpmFactor(2));

el('export-mode').querySelectorAll('button').forEach(button => button.addEventListener('click', () => {
  settings.exportMode = button.dataset.mode;
  saveSettings();
  renderExport();
}));
initDropdown('export-format', value => { settings.format = value; saveSettings(); renderExport(); });
initDropdown('export-kbps', value => { settings.kbps = Number(value); saveSettings(); renderExport(); });
initDropdown('export-rate', value => { settings.sampleRate = Number(value); saveSettings(); renderExport(); });
initDropdown('export-bits', value => { settings.bitDepth = Number(value); saveSettings(); renderExport(); });
el('export-folder').addEventListener('click', async () => {
  const chosen = await bridge?.pickFolder?.('Where should exports go?');
  if (chosen) { settings.outputFolder = chosen; saveSettings(); renderExport(); }
});
el('export-folder-default').addEventListener('click', () => { settings.outputFolder = ''; saveSettings(); renderExport(); });
el('export-folder-open').addEventListener('click', async () => {
  try { await bridge?.openFolder?.(settings.outputFolder || state.contentFolder || await bridge.contentFolder()); } catch (error) { toast(cleanError(error), true); }
});
el('export-apply').addEventListener('click', () => { exportChoices.applyPractice = !exportChoices.applyPractice; renderExport(); });
el('export-loop').addEventListener('click', () => { exportChoices.loopOnly = !exportChoices.loopOnly; renderExport(); });
el('export-now').addEventListener('click', () => void exportNow());
el('export-close').addEventListener('click', closeExport);
el('export-dialog').addEventListener('click', event => { if (event.target === el('export-dialog')) closeExport(); });
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !el('export-dialog').hidden) closeExport(); });

// Batch.
const batchInput = el('batch-input');
el('batch-add').addEventListener('click', () => batchInput.click());
batchInput.addEventListener('change', () => { addBatchFiles(batchInput.files); batchInput.value = ''; });
el('batch-start').addEventListener('click', () => void runBatch());
el('batch-clear').addEventListener('click', () => { state.batch = state.batch.filter(item => item.status === 'queued' || item.status === 'working'); renderBatch(); });
const batchDrop = el('batch-drop');
batchDrop.addEventListener('dragover', event => { event.preventDefault(); batchDrop.classList.add('drag-over'); });
batchDrop.addEventListener('dragleave', () => batchDrop.classList.remove('drag-over'));
batchDrop.addEventListener('drop', event => { event.preventDefault(); batchDrop.classList.remove('drag-over'); addBatchFiles(droppedFiles(event.dataTransfer.files)); });

// Settings.
el('settings-folder').addEventListener('click', async () => {
  const chosen = await bridge?.pickFolder?.('Where should exports go?');
  if (chosen) { settings.outputFolder = chosen; saveSettings(); void renderSettings(); renderExport(); }
});
el('settings-folder-reset').addEventListener('click', () => { settings.outputFolder = ''; saveSettings(); void renderSettings(); renderExport(); });
initDropdown('settings-rate', value => { settings.sampleRate = Number(value); saveSettings(); renderExport(); });
initDropdown('settings-bits', value => { settings.bitDepth = Number(value); saveSettings(); renderExport(); });
initDropdown('settings-format', value => { settings.format = value; saveSettings(); renderExport(); });
el('settings-split').addEventListener('click', () => { settings.splitVocals = !settings.splitVocals; saveSettings(); void renderSettings(); renderBatchPlan(); });
initDropdown('settings-mode', value => { settings.mode = value; saveSettings(); renderModePicker(); });

/** Quick or Full, chosen right where the song is dropped. */
function renderModePicker() {
  document.querySelectorAll('#mode-picker button').forEach(button => {
    const chosen = button.dataset.mode === settings.mode;
    button.classList.toggle('active', chosen);
    button.setAttribute('aria-checked', String(chosen));
  });
  el('hd-switch').classList.toggle('on', settings.hd);
  el('hd-switch').setAttribute('aria-checked', String(settings.hd));
  el('hd-switch-wrap').classList.toggle('on', settings.hd);
  el('settings-hd').classList.toggle('on', settings.hd);
  el('settings-hd').setAttribute('aria-checked', String(settings.hd));
  renderBatchPlan();
}
const toggleHd = () => { settings.hd = !settings.hd; saveSettings(); renderModePicker(); };
el('hd-switch').addEventListener('click', event => { event.preventDefault(); toggleHd(); });
el('settings-hd').addEventListener('click', toggleHd);
document.querySelectorAll('#mode-picker button').forEach(button => button.addEventListener('click', () => {
  settings.mode = button.dataset.mode;
  saveSettings();
  renderModePicker();
  dropdowns['settings-mode']?.set(settings.mode);
}));
renderModePicker();
el('settings-gpu').addEventListener('click', async () => {
  settings.gpu = !settings.gpu;
  saveSettings();
  await bridge?.stemConfigure?.({ provider: settings.gpu ? 'dml' : 'cpu' });
  void renderSettings();
  if (state.working) toast('Takes effect on the next song.');
});
void bridge?.stemConfigure?.({ provider: settings.gpu ? 'dml' : 'cpu' });
el('settings-transparency').addEventListener('click', () => {
  settings.reduceTransparency = !settings.reduceTransparency;
  saveSettings();
  applyAppearance();
  void renderSettings();
});
const downloadModel = async (which) => {
  if (!bridge) return;
  el('model-bar-wrap').hidden = false;
  progressSink = ({ fraction }) => { el('model-bar').style.width = `${Math.round(fraction * 100)}%`; };
  try {
    await ({ demucs: bridge.stemDownload, karaoke: bridge.stemDownloadKaraoke, quick: bridge.stemDownloadQuick, hd: bridge.stemDownloadHd, hdvocals: bridge.stemDownloadHdVocals, hdkara: bridge.stemDownloadHdKaraoke }[which])();
    toast('Model downloaded.');
  } catch (error) {
    toast(cleanError(error) || 'The download failed.', true);
  } finally {
    progressSink = null;
    el('model-bar-wrap').hidden = true;
    void renderSettings();
  }
};
el('model-demucs-get').addEventListener('click', () => void downloadModel('demucs'));
el('model-kara-get').addEventListener('click', () => void downloadModel('karaoke'));
el('model-quick-get').addEventListener('click', () => void downloadModel('quick'));
el('model-hd-get').addEventListener('click', () => void downloadModel('hd'));
el('model-hdvocals-get').addEventListener('click', () => void downloadModel('hdvocals'));
el('model-hdkara-get').addEventListener('click', () => void downloadModel('hdkara'));
el('cache-clear').addEventListener('click', async () => {
  if (!bridge?.stemClearCache) return;
  try {
    await bridge.stemClearCache();
    state.library = [];
    renderLibrary();
    void renderSettings();
    toast('Separated songs cleared.');
  } catch (error) {
    toast(cleanError(error), true);
  }
});

// Window chrome, only under Electron.
if (bridge?.isDesktop) {
  // Each platform's own caption buttons, where that platform puts them.
  const mac = bridge.platform === 'darwin';
  el('window-controls').hidden = !mac;
  el('window-controls-win').hidden = mac;
  const wire = (id, action) => el(id).addEventListener('click', () => bridge[action]());
  wire('win-min', 'minimize'); wire('win-max', 'maximize'); wire('win-close', 'close');
  wire('winx-min', 'minimize'); wire('winx-max', 'maximize'); wire('winx-close', 'close');
}

// The About screen's facts, and where exports go, from the main process.
void (async () => {
  if (!bridge?.appInfo) return;
  try {
    const info = await bridge.appInfo();
    state.contentFolder = info.contentFolder;
    el('about-version').textContent = `Version ${info.version} · ${info.platform === 'win32' ? 'Windows' : info.platform === 'darwin' ? 'macOS' : 'Linux'}`;
    el('about-content').textContent = info.contentFolder;
    renderExport();
  } catch { /* the defaults stand */ }
})();
document.querySelectorAll('[data-external]').forEach(link => link.addEventListener('click', event => {
  event.preventDefault();
  void bridge?.openExternal?.(link.dataset.external);
}));

// Licence and trial.
el('licence-open').addEventListener('click', () => openActivate());
el('trial-enter-key').addEventListener('click', () => openActivate());
el('licence-deactivate').addEventListener('click', () => void deactivateNow());
el('activate-close').addEventListener('click', closeActivate);
el('activate-go').addEventListener('click', () => void activateNow());
el('activate-buy').addEventListener('click', () => void bridge?.openExternal?.('https://amanorsac.studio'));
el('activate-key').addEventListener('keydown', event => { if (event.key === 'Enter') void activateNow(); });
el('activate-key').addEventListener('input', () => {
  // Typed or pasted any old way, shown as the key is printed.
  const raw = el('activate-key').value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
  el('activate-key').value = raw.match(/.{1,4}/g)?.join('-') || '';
});
el('activate').addEventListener('click', event => { if (event.target === el('activate')) closeActivate(); });
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !el('activate').hidden) closeActivate(); });
bridge?.onLicenseChanged?.(status => { state.license = status; renderLicense(); });
renderLicense();
void refreshLicense();

renderExport();
renderBatch();
void refreshLibrary();
