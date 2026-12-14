/**
 * Listening to a song the way a musician would: its tempo and beats, its
 * key, the chords under each bar, and a stem's melody as MIDI notes.
 *
 * Pure arithmetic on typed arrays, shared by the page's analysis worker and
 * the tests. Everything works on the stems rather than the finished mix,
 * which is the point: the drums alone give a clean pulse, the instruments
 * without the drums and voice give clean harmony, and the bass alone says
 * which note a chord stands on.
 */

/* ------------------------------------------------------------------ *
 * Basics
 * ------------------------------------------------------------------ */

const NOTE_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const NOTE_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

/** Keys written with flats: F, Bb, Eb, Ab, Db, Gb major and their relative minors. */
const FLAT_MAJORS = new Set([5, 10, 3, 8, 1, 6]);
const usesFlats = (tonic, mode) => FLAT_MAJORS.has(mode === 'minor' ? (tonic + 3) % 12 : tonic);
const noteName = (pc, flats) => (flats ? NOTE_FLAT : NOTE_SHARP)[((pc % 12) + 12) % 12];

/** Stereo to mono, then down by an integer factor through a box filter. */
function downmix(left, right, factor) {
  const n = Math.floor(left.length / factor);
  const out = new Float32Array(n);
  const scale = 0.5 / factor;
  for (let i = 0; i < n; i += 1) {
    let sum = 0;
    const base = i * factor;
    for (let j = 0; j < factor; j += 1) sum += left[base + j] + (right ? right[base + j] : left[base + j]);
    out[i] = sum * scale;
  }
  return out;
}

/** Further down by an integer factor, mono to mono. */
function decimate(data, factor) {
  const n = Math.floor(data.length / factor);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    let sum = 0;
    const base = i * factor;
    for (let j = 0; j < factor; j += 1) sum += data[base + j];
    out[i] = sum / factor;
  }
  return out;
}

/** Sum several mono signals of the same length. */
function sumMono(parts) {
  const present = parts.filter(Boolean);
  if (!present.length) return new Float32Array(0);
  const n = Math.min(...present.map(part => part.length));
  const out = new Float32Array(n);
  present.forEach(part => { for (let i = 0; i < n; i += 1) out[i] += part[i]; });
  return out;
}

/** Root-mean-square level of a whole signal. */
function rms(data) {
  if (!data.length) return 0;
  let sum = 0;
  for (let i = 0; i < data.length; i += 1) sum += data[i] * data[i];
  return Math.sqrt(sum / data.length);
}

/* ------------------------------------------------------------------ *
 * FFT: iterative radix-2, in place, tables built once per size.
 * ------------------------------------------------------------------ */
const fftCache = new Map();
function fftPlan(n) {
  if (fftCache.has(n)) return fftCache.get(n);
  const bits = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i += 1) {
    let r = 0;
    for (let b = 0; b < bits; b += 1) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i += 1) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = -Math.sin(2 * Math.PI * i / n); }
  const win = new Float32Array(n);
  for (let i = 0; i < n; i += 1) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
  const plan = { n, rev, cos, sin, win, re: new Float64Array(n), im: new Float64Array(n) };
  fftCache.set(n, plan);
  return plan;
}

/** Magnitude spectrum (n/2+1 bins) of a Hann-windowed frame starting at `start`. */
function magnitudes(signal, start, plan, out) {
  const { n, rev, cos, sin, win, re, im } = plan;
  for (let i = 0; i < n; i += 1) {
    const at = start + i;
    const v = at >= 0 && at < signal.length ? signal[at] * win[i] : 0;
    re[rev[i]] = v;
    im[rev[i]] = 0;
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0, k = 0; j < half; j += 1, k += step) {
        const a = i + j;
        const b = a + half;
        const tr = re[b] * cos[k] - im[b] * sin[k];
        const ti = re[b] * sin[k] + im[b] * cos[k];
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
      }
    }
  }
  for (let k = 0; k <= n / 2; k += 1) out[k] = Math.hypot(re[k], im[k]);
  return out;
}

/* ------------------------------------------------------------------ *
 * Tempo and beats
 * ------------------------------------------------------------------ */

/**
 * How much new sound arrives in each frame: the rise in log energy across
 * the spectrum. Peaks where something is struck.
 * @returns {{ env: Float32Array, fps: number, offset: number }}
 */
function onsetEnvelope(mono, rate, n = 1024, hop = 128) {
  const plan = fftPlan(n);
  const frames = Math.max(0, Math.floor((mono.length - n) / hop) + 1);
  const env = new Float32Array(frames);
  let prev = new Float32Array(n / 2 + 1);
  let cur = new Float32Array(n / 2 + 1);
  const top = Math.min(n / 2, Math.round(2500 * n / rate));
  for (let f = 0; f < frames; f += 1) {
    magnitudes(mono, f * hop, plan, cur);
    let flux = 0;
    // Kick and snare carry the beat; the hi-hats' ticks between them would
    // double the tempo, so the top of the spectrum is left out.
    for (let k = 1; k <= top; k += 1) {
      const v = Math.log1p(cur[k] * 100);
      cur[k] = v;
      const d = v - prev[k];
      if (d > 0) flux += d;
    }
    env[f] = flux;
    [prev, cur] = [cur, prev];
  }
  // Take out the slow swell so only the strikes stand up.
  const span = Math.round(rate / hop * 0.5);
  const out = new Float32Array(frames);
  let acc = 0;
  for (let f = 0; f < frames; f += 1) {
    acc += env[f];
    if (f > 2 * span) acc -= env[f - 2 * span - 1];
    const count = Math.min(f + 1, 2 * span + 1);
    out[Math.max(0, f - span)] = Math.max(0, env[Math.max(0, f - span)] - acc / count);
  }
  let peak = 0;
  for (let f = 0; f < frames; f += 1) if (out[f] > peak) peak = out[f];
  if (peak > 0) for (let f = 0; f < frames; f += 1) out[f] /= peak;
  // The window looks ahead: a strike registers as it enters the frame's far
  // end, so a frame's onset belongs near its end, not its start.
  return { env: out, fps: rate / hop, offset: 0.8 * n / rate };
}

/**
 * The tempo, from how the onsets repeat: autocorrelation over the lags of
 * 50 to 220 beats a minute, leaning toward the tempos songs actually have.
 */
function estimateTempo(env, fps) {
  const minLag = Math.floor(fps * 60 / 220);
  const maxLag = Math.ceil(fps * 60 / 50);
  const n = env.length;
  if (n < maxLag * 2) return { bpm: 0, confidence: 0 };
  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += env[i];
  mean /= n;
  const centred = new Float32Array(n);
  for (let i = 0; i < n; i += 1) centred[i] = env[i] - mean;
  let zero = 0;
  for (let i = 0; i < n; i += 1) zero += centred[i] * centred[i];
  const top = Math.min(n - 1, 2 * maxLag + 2);
  const ac = new Float32Array(top + 1);
  for (let lag = minLag - 1; lag <= top; lag += 1) {
    let sum = 0;
    for (let i = 0; i + lag < n; i += 1) sum += centred[i] * centred[i + lag];
    ac[lag] = sum / (n - lag);
  }
  // A lag also scores for its double: the beat is reinforced by the bar.
  let best = -Infinity;
  let bestLag = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const bpm = 60 * fps / lag;
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 115) / 0.7) ** 2);
    const doubled = 2 * lag <= top ? ac[2 * lag] * 0.5 : 0;
    const score = (ac[lag] + doubled) * prior;
    if (score > best) { best = score; bestLag = lag; }
  }
  // Parabolic refinement between neighbouring lags.
  const a = ac[bestLag - 1];
  const b = ac[bestLag];
  const c = ac[bestLag + 1];
  const shift = (a - 2 * b + c) !== 0 ? 0.5 * (a - c) / (a - 2 * b + c) : 0;
  const lag = bestLag + Math.max(-0.5, Math.min(0.5, shift));
  return { bpm: 60 * fps / lag, confidence: zero > 0 ? Math.max(0, Math.min(1, ac[bestLag] / (zero / n))) : 0 };
}

/**
 * Beats by dynamic programming (Ellis, 2007): the chain of onsets that best
 * keeps the tempo's spacing.
 * @returns {number[]} beat times in seconds
 */
function trackBeats(env, fps, bpm, offset = 0) {
  const n = env.length;
  if (!bpm || !n) return [];
  const period = fps * 60 / bpm;
  const tightness = 100;
  const score = new Float32Array(n);
  const back = new Int32Array(n).fill(-1);
  const lo = Math.round(period / 2);
  const hi = Math.round(period * 2);
  for (let t = 0; t < n; t += 1) {
    let best = 0;
    let from = -1;
    for (let tau = t - hi; tau <= t - lo; tau += 1) {
      if (tau < 0) continue;
      const g = Math.log((t - tau) / period);
      const s = score[tau] - tightness * g * g;
      if (from < 0 || s > best) { best = s; from = tau; }
    }
    score[t] = env[t] + (from >= 0 ? Math.max(0, best) : 0);
    back[t] = from >= 0 && best > 0 ? from : -1;
  }
  // End on the best-scoring frame within the last period.
  let end = n - 1;
  for (let t = Math.max(0, n - Math.round(period)); t < n; t += 1) if (score[t] > score[end]) end = t;
  const frames = [];
  for (let t = end; t >= 0; t = back[t]) frames.push(t);
  frames.reverse();
  // The chain can start late, after a quiet intro; carry the grid back to the top.
  const out = frames.map(f => f / fps + offset);
  const step = 60 / bpm;
  while (out.length && out[0] - step > -0.01) out.unshift(Math.max(0, out[0] - step));
  return out;
}

/* ------------------------------------------------------------------ *
 * Chroma: how much of each of the twelve notes is sounding.
 * ------------------------------------------------------------------ */

/**
 * @returns {{ frames: Float32Array[], hopSeconds: number, energy: Float32Array }}
 */
function chromagram(mono, rate, n, hop, lowHz, highHz) {
  const plan = fftPlan(n);
  const bins = n / 2 + 1;
  // Each FFT bin feeds the pitch class it lands nearest, weighted by how near.
  const map = [];
  for (let k = 1; k < bins; k += 1) {
    const hz = k * rate / n;
    if (hz < lowHz || hz > highHz) continue;
    const midi = 69 + 12 * Math.log2(hz / 440);
    const nearest = Math.round(midi);
    const weight = Math.max(0, 1 - 2 * Math.abs(midi - nearest));
    if (weight > 0) map.push([k, ((nearest % 12) + 12) % 12, weight]);
  }
  const count = Math.max(0, Math.floor((mono.length - n) / hop) + 1);
  const spectrum = new Float32Array(bins);
  const frames = [];
  const energy = new Float32Array(count);
  for (let f = 0; f < count; f += 1) {
    magnitudes(mono, f * hop, plan, spectrum);
    const chroma = new Float32Array(12);
    for (const [k, pc, w] of map) chroma[pc] += spectrum[k] * w;
    let total = 0;
    for (let p = 0; p < 12; p += 1) total += chroma[p];
    energy[f] = total;
    frames.push(chroma);
  }
  return { frames, hopSeconds: hop / rate, energy };
}

/** Average the chroma frames between consecutive times. */
function syncChroma(chroma, times) {
  const out = [];
  for (let i = 0; i < times.length - 1; i += 1) {
    const a = Math.floor(times[i] / chroma.hopSeconds);
    const b = Math.max(a + 1, Math.floor(times[i + 1] / chroma.hopSeconds));
    const sum = new Float32Array(12);
    let energy = 0;
    let used = 0;
    for (let f = a; f < b && f < chroma.frames.length; f += 1) {
      if (f < 0) continue;
      for (let p = 0; p < 12; p += 1) sum[p] += chroma.frames[f][p];
      energy += chroma.energy[f];
      used += 1;
    }
    if (used) { for (let p = 0; p < 12; p += 1) sum[p] /= used; energy /= used; }
    out.push({ chroma: sum, energy });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Key
 * ------------------------------------------------------------------ */

// Krumhansl & Kessler's probe-tone profiles.
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function correlate(a, b) {
  const n = a.length;
  let ma = 0; let mb = 0;
  for (let i = 0; i < n; i += 1) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0; let da = 0; let db = 0;
  for (let i = 0; i < n; i += 1) {
    const x = a[i] - ma; const y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

const MAJOR_CHORDS = [[0, ''], [2, 'm'], [4, 'm'], [5, ''], [7, ''], [9, 'm']];
const MINOR_CHORDS = [[0, 'm'], [3, ''], [5, 'm'], [7, 'm'], [7, ''], [8, ''], [10, '']];

/** How well a key explains the chords: time spent on its own chords, and on its home chord. */
function chordKeyScore(chords, tonic, mode) {
  const own = mode === 'major' ? MAJOR_CHORDS : MINOR_CHORDS;
  let total = 0; let inKey = 0; let home = 0;
  const named = chords.filter(c => c.root >= 0);
  named.forEach(c => {
    const length = c.end - c.start;
    total += length;
    const interval = (c.root - tonic + 12) % 12;
    if (own.some(([i, q]) => i === interval && q === c.quality)) inKey += length;
    if (interval === 0 && c.quality === (mode === 'major' ? '' : 'm')) home += length;
  });
  if (!total) return 0;
  const isHome = c => c && (c.root - tonic + 12) % 12 === 0 && c.quality === (mode === 'major' ? '' : 'm');
  const ends = (isHome(named[0]) ? 0.08 : 0) + (isHome(named[named.length - 1]) ? 0.08 : 0);
  return inKey / total + 0.4 * home / total + ends;
}

/**
 * The key whose profile best matches the song's overall note balance, and
 * whose chords best explain the chords heard, when they are known.
 */
function estimateKey(totalChroma, chords = null) {
  let best = { tonic: 0, mode: 'major', score: -Infinity };
  let second = -Infinity;
  for (let tonic = 0; tonic < 12; tonic += 1) {
    const rotated = Array.from({ length: 12 }, (_, i) => totalChroma[(i + tonic) % 12]);
    for (const [mode, profile] of [['major', MAJOR_PROFILE], ['minor', MINOR_PROFILE]]) {
      const score = correlate(rotated, profile) * (chords ? 0.5 : 1) + (chords ? chordKeyScore(chords, tonic, mode) : 0);
      if (score > best.score) { second = best.score; best = { tonic, mode, score }; } else if (score > second) second = score;
    }
  }
  const flats = usesFlats(best.tonic, best.mode);
  return {
    tonic: best.tonic,
    mode: best.mode,
    name: `${noteName(best.tonic, flats)} ${best.mode}`,
    confidence: Math.max(0, Math.min(1, (best.score - second) * 4)),
  };
}

/* ------------------------------------------------------------------ *
 * Chords
 * ------------------------------------------------------------------ */

const CHORD_QUALITIES = [
  { suffix: '', notes: [0, 4, 7] },
  { suffix: 'm', notes: [0, 3, 7] },
];

function chordTemplates() {
  const templates = [];
  for (const quality of CHORD_QUALITIES) {
    for (let root = 0; root < 12; root += 1) {
      const t = new Float32Array(12);
      quality.notes.forEach((interval, i) => { t[(root + interval) % 12] = i === 0 ? 1.1 : 1; });
      templates.push({ root, quality: quality.suffix, template: t });
    }
  }
  return templates;
}

/** Cosine of the angle between two mean-removed chroma vectors. */
function chordFit(chroma, template) {
  return correlate(chroma, template);
}

/**
 * One chord per beat, smoothed so a chord only changes when the evidence
 * insists, then joined into spans.
 * @param beats beat times in seconds
 * @param harmony beat-synchronous harmony chroma (one per beat gap)
 * @param bass beat-synchronous bass chroma, or null
 * @param duration the song's length in seconds
 * @returns {{ start: number, end: number, root: number, quality: string }[]} root -1 for no chord
 */
function detectChords(beats, harmony, bass, duration) {
  const templates = chordTemplates();
  const states = templates.length + 1; // the last is "no chord"
  const T = harmony.length;
  if (!T) return [];
  const peakEnergy = Math.max(...harmony.map(h => h.energy), 1e-9);
  const emission = harmony.map((h, t) => {
    const row = new Float32Array(states);
    const quiet = h.energy < peakEnergy * 0.04;
    const bassChroma = bass?.[t]?.chroma;
    let bassRoot = -1;
    let bassClarity = 0;
    if (bassChroma && bass[t].energy > 0) {
      let max = 0; let total = 0;
      for (let p = 0; p < 12; p += 1) { total += bassChroma[p]; if (bassChroma[p] > max) { max = bassChroma[p]; bassRoot = p; } }
      bassClarity = total > 0 ? max / total : 0;
    }
    templates.forEach((tpl, s) => {
      let fit = chordFit(h.chroma, tpl.template);
      if (bassRoot === tpl.root) fit += 0.35 * bassClarity;
      else if (bassRoot >= 0 && tpl.template[bassRoot] > 0) fit += 0.1 * bassClarity; // an inversion
      row[s] = quiet ? fit - 1 : fit;
    });
    row[states - 1] = quiet ? 0.6 : 0.05;
    return row;
  });
  // Viterbi with one price for changing chord, whatever the change.
  const change = 0.45;
  let prev = Float32Array.from(emission[0]);
  const back = [new Int16Array(states).fill(-1)];
  for (let t = 1; t < T; t += 1) {
    let bestPrev = 0;
    for (let s = 1; s < states; s += 1) if (prev[s] > prev[bestPrev]) bestPrev = s;
    const cur = new Float32Array(states);
    const ptr = new Int16Array(states);
    for (let s = 0; s < states; s += 1) {
      const stay = prev[s];
      const move = prev[bestPrev] - change;
      if (stay >= move) { cur[s] = stay + emission[t][s]; ptr[s] = s; } else { cur[s] = move + emission[t][s]; ptr[s] = bestPrev; }
    }
    back.push(ptr);
    prev = cur;
  }
  let state = 0;
  for (let s = 1; s < states; s += 1) if (prev[s] > prev[state]) state = s;
  const path = new Int16Array(T);
  for (let t = T - 1; t >= 0; t -= 1) { path[t] = state; if (t > 0) state = back[t][state]; }

  const spans = [];
  for (let t = 0; t < T; t += 1) {
    const s = path[t];
    const start = t === 0 ? 0 : beats[t];
    const end = t === T - 1 ? duration : beats[t + 1];
    const root = s === states - 1 ? -1 : templates[s].root;
    const quality = s === states - 1 ? '' : templates[s].quality;
    const last = spans[spans.length - 1];
    if (last && last.root === root && last.quality === quality) last.end = end;
    else spans.push({ start, end, root, quality });
  }
  return spans;
}

/** "F#m", "Bb", or "N.C." for no chord, spelled for the key, shifted by `semitones`. */
function chordLabel(chord, key, semitones = 0) {
  if (!chord || chord.root < 0) return 'N.C.';
  const tonic = key ? (key.tonic + semitones + 120) % 12 : 0;
  const flats = key ? usesFlats(tonic, key.mode) : false;
  return `${noteName(chord.root + semitones + 120, flats)}${chord.quality}`;
}

function keyLabel(key, semitones = 0) {
  if (!key) return '';
  const tonic = (key.tonic + semitones + 120) % 12;
  return `${noteName(tonic, usesFlats(tonic, key.mode))} ${key.mode}`;
}

/**
 * Which beat starts each bar: the one of every four where the harmony
 * changes most and the low end hits hardest.
 */
function findDownbeat(beats, harmony, env, fps, offset) {
  if (beats.length < 8) return 0;
  const scores = [0, 0, 0, 0];
  for (let i = 1; i < harmony.length; i += 1) {
    const change = 1 - Math.max(0, correlate(harmony[i].chroma, harmony[i - 1].chroma));
    const frame = Math.round((beats[i] - offset) * fps);
    const hit = env[Math.max(0, Math.min(env.length - 1, frame))] || 0;
    scores[i % 4] += change + 0.5 * hit;
  }
  let best = 0;
  for (let p = 1; p < 4; p += 1) if (scores[p] > scores[best]) best = p;
  return best;
}

/* ------------------------------------------------------------------ *
 * The whole analysis
 * ------------------------------------------------------------------ */

/**
 * @param {object} input
 * @param {Float32Array} input.pulse  mono at 11025 Hz: the drums, or the whole mix
 * @param {Float32Array} input.harmony mono at 11025 Hz: the pitched instruments, no drums or voice
 * @param {Float32Array|null} input.bass mono at 11025 Hz, or null
 * @param {number} input.duration seconds
 */
function analyse({ pulse, harmony, bass, duration }) {
  const rate = 11025;
  const onset = onsetEnvelope(pulse, rate);
  let { bpm, confidence } = estimateTempo(onset.env, onset.fps);
  let beats = trackBeats(onset.env, onset.fps, bpm, onset.offset);
  // Too few beats for a grid: use the tempo's spacing all the way through.
  if (beats.length < 4 && bpm) {
    beats = [];
    for (let t = 0; t < duration; t += 60 / bpm) beats.push(t);
  }
  if (!beats.length) {
    beats = [];
    for (let t = 0; t < duration; t += 0.5) beats.push(t);
  }
  // Measure the tempo from the beats actually found, which is steadier.
  // A straight line through the beats gives the spacing far finer than one
  // frame; a song that drifts still gets its average.
  if (beats.length > 8) {
    const n = beats.length;
    const meanI = (n - 1) / 2;
    const meanT = beats.reduce((a, b) => a + b, 0) / n;
    let num = 0; let den = 0;
    beats.forEach((t, i) => { num += (i - meanI) * (t - meanT); den += (i - meanI) ** 2; });
    if (num > 0) bpm = 60 / (num / den);
  }

  const chroma = chromagram(harmony, rate, 4096, 1024, 80, 2000);
  const grid = [...beats, duration];
  const harmonyBeats = syncChroma(chroma, grid);
  let bassBeats = null;
  if (bass && rms(bass) > 1e-4) {
    const low = decimate(bass, 4); // 2756.25 Hz
    const bassChroma = chromagram(low, rate / 4, 2048, 256, 35, 300);
    bassBeats = syncChroma(bassChroma, grid);
  }

  // The key from the harmony, with the bass's notes counted as strongly:
  // what the bass keeps returning to is usually home.
  const total = new Float32Array(12);
  const addUp = (beatsChroma, weight) => {
    const sum = new Float32Array(12);
    beatsChroma.forEach(h => { for (let p = 0; p < 12; p += 1) sum[p] += h.chroma[p]; });
    const norm = sum.reduce((a, b) => a + b, 0) || 1;
    for (let p = 0; p < 12; p += 1) total[p] += weight * sum[p] / norm;
  };
  addUp(harmonyBeats, 1);
  if (bassBeats) addUp(bassBeats, 0.6);
  const chords = detectChords(beats, harmonyBeats, bassBeats, duration);
  const key = estimateKey(total, chords);
  const downbeat = findDownbeat(beats, harmonyBeats, onset.env, onset.fps, onset.offset);

  return {
    version: 1,
    bpm: Math.round(bpm * 10) / 10,
    tempoConfidence: confidence,
    beats: beats.map(t => Math.round(t * 1000) / 1000),
    downbeat,
    key,
    chords: chords.map(c => ({ ...c, start: Math.round(c.start * 1000) / 1000, end: Math.round(c.end * 1000) / 1000 })),
  };
}

/* ------------------------------------------------------------------ *
 * Melody to MIDI
 * ------------------------------------------------------------------ */

/**
 * YIN pitch tracking (de Cheveigné & Kawahara, 2002), one estimate a hop.
 * @returns {{ midi: Float32Array, level: Float32Array, hopSeconds: number }} midi 0 where unvoiced
 */
function trackPitch(mono, rate, minHz, maxHz, windowSize, hop, threshold = 0.15) {
  const tauMin = Math.max(2, Math.floor(rate / maxHz));
  const tauMax = Math.ceil(rate / minHz);
  const frames = Math.max(0, Math.floor((mono.length - windowSize - tauMax) / hop));
  const midi = new Float32Array(frames);
  const level = new Float32Array(frames);
  const d = new Float32Array(tauMax + 2);
  for (let f = 0; f < frames; f += 1) {
    const start = f * hop;
    let energy = 0;
    for (let j = 0; j < windowSize; j += 1) energy += mono[start + j] * mono[start + j];
    level[f] = Math.sqrt(energy / windowSize);
    if (level[f] < 1e-4) continue;
    for (let tau = 1; tau <= tauMax + 1; tau += 1) {
      let sum = 0;
      for (let j = 0; j < windowSize; j += 1) {
        const diff = mono[start + j] - mono[start + j + tau];
        sum += diff * diff;
      }
      d[tau] = sum;
    }
    // Cumulative mean normalised difference.
    let running = 0;
    let found = -1;
    const cmnd = new Float32Array(tauMax + 2);
    cmnd[0] = 1;
    for (let tau = 1; tau <= tauMax + 1; tau += 1) {
      running += d[tau];
      cmnd[tau] = running > 0 ? d[tau] * tau / running : 1;
    }
    for (let tau = tauMin; tau <= tauMax; tau += 1) {
      if (cmnd[tau] < threshold) {
        while (tau + 1 <= tauMax && cmnd[tau + 1] < cmnd[tau]) tau += 1;
        found = tau;
        break;
      }
    }
    if (found < 0) continue;
    const a = cmnd[found - 1]; const b = cmnd[found]; const c = cmnd[found + 1];
    const shift = (a - 2 * b + c) !== 0 ? 0.5 * (a - c) / (a - 2 * b + c) : 0;
    const period = found + Math.max(-1, Math.min(1, shift));
    midi[f] = 69 + 12 * Math.log2(rate / period / 440);
  }
  return { midi, level, hopSeconds: hop / rate };
}

/**
 * Stable stretches of pitch become notes.
 * @returns {{ start: number, end: number, pitch: number, velocity: number }[]}
 */
function pitchToNotes({ midi, level, hopSeconds }, { minSeconds = 0.07, gateRatio = 0.04 } = {}) {
  const n = midi.length;
  let loudest = 0;
  for (let i = 0; i < n; i += 1) if (midi[i] > 0 && level[i] > loudest) loudest = level[i];
  const gate = loudest * gateRatio;
  // A 5-frame median, voiced frames only, to steady vibrato and stray octaves.
  const smooth = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    if (!(midi[i] > 0) || level[i] < gate) continue;
    const near = [];
    for (let j = i - 2; j <= i + 2; j += 1) if (j >= 0 && j < n && midi[j] > 0 && level[j] >= gate) near.push(midi[j]);
    near.sort((a, b) => a - b);
    smooth[i] = near[Math.floor(near.length / 2)];
  }
  const notes = [];
  let i = 0;
  while (i < n) {
    if (!smooth[i]) { i += 1; continue; }
    const startFrame = i;
    const values = [smooth[i]];
    let peak = level[i];
    i += 1;
    while (i < n && smooth[i]) {
      const sorted = [...values].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      if (Math.abs(smooth[i] - median) > 0.6) break;
      values.push(smooth[i]);
      if (level[i] > peak) peak = level[i];
      i += 1;
    }
    const start = startFrame * hopSeconds;
    const end = i * hopSeconds;
    if (end - start < minSeconds) continue;
    values.sort((a, b) => a - b);
    const pitch = Math.round(values[Math.floor(values.length / 2)]);
    const db = 20 * Math.log10(Math.max(1e-6, peak / loudest));
    const velocity = Math.max(30, Math.min(120, Math.round(110 + db * 2)));
    const last = notes[notes.length - 1];
    // A note split by a breath-length gap at the same pitch is one note.
    if (last && last.pitch === pitch && start - last.end < 0.03) last.end = end;
    else notes.push({ start, end, pitch, velocity });
  }
  return notes;
}

/** A Standard MIDI File, format 0, one track. */
function writeMidi(notes, { bpm = 120, name = 'Easy Stems', program = 0 } = {}) {
  const ppq = 480;
  const tempo = bpm > 0 ? bpm : 120;
  const ticksPerSecond = ppq * tempo / 60;
  const events = [];
  notes.forEach(note => {
    events.push({ tick: Math.round(note.start * ticksPerSecond), order: 1, bytes: [0x90, note.pitch, note.velocity] });
    events.push({ tick: Math.max(Math.round(note.start * ticksPerSecond) + 1, Math.round(note.end * ticksPerSecond)), order: 0, bytes: [0x80, note.pitch, 0] });
  });
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);

  const track = [];
  const varLen = value => {
    const bytes = [value & 0x7f];
    let v = value >> 7;
    while (v > 0) { bytes.unshift((v & 0x7f) | 0x80); v >>= 7; }
    return bytes;
  };
  const meta = (type, data) => [0x00, 0xff, type, ...varLen(data.length), ...data];
  const text = [...new TextEncoder().encode(name)].slice(0, 120);
  track.push(...meta(0x03, text));
  const usPerBeat = Math.round(60000000 / tempo);
  track.push(...meta(0x51, [(usPerBeat >> 16) & 0xff, (usPerBeat >> 8) & 0xff, usPerBeat & 0xff]));
  track.push(...meta(0x58, [4, 2, 24, 8]));
  track.push(0x00, 0xc0, program & 0x7f);
  let lastTick = 0;
  events.forEach(event => {
    track.push(...varLen(event.tick - lastTick), ...event.bytes);
    lastTick = event.tick;
  });
  track.push(0x00, 0xff, 0x2f, 0x00);

  const out = new Uint8Array(14 + 8 + track.length);
  const view = new DataView(out.buffer);
  out.set([0x4d, 0x54, 0x68, 0x64], 0); view.setUint32(4, 6); view.setUint16(8, 0); view.setUint16(10, 1); view.setUint16(12, ppq);
  out.set([0x4d, 0x54, 0x72, 0x6b], 14); view.setUint32(18, track.length);
  out.set(track, 22);
  return out.buffer;
}

/**
 * A stem's tune as MIDI: the lead line for a voice, the bass line for a bass.
 * @param {'melody'|'bass'} kind
 * @param {Float32Array} mono at 11025 Hz
 */
function stemToMidi(mono, kind, { bpm = 120, name = 'Easy Stems' } = {}) {
  let track;
  if (kind === 'bass') {
    const low = decimate(mono, 4); // 2756.25 Hz
    track = trackPitch(low, 11025 / 4, 30, 400, 192, 32, 0.2);
  } else {
    track = trackPitch(mono, 11025, 70, 1100, 384, 128, 0.15);
  }
  const notes = pitchToNotes(track, { minSeconds: kind === 'bass' ? 0.08 : 0.07 });
  return { notes, bytes: writeMidi(notes, { bpm, name, program: kind === 'bass' ? 33 : 0 }) };
}

if (typeof module !== 'undefined') {
  module.exports = {
    downmix, decimate, sumMono, rms, onsetEnvelope, estimateTempo, trackBeats, chromagram, syncChroma,
    estimateKey, detectChords, chordLabel, keyLabel, analyse, trackPitch, pitchToNotes, writeMidi, stemToMidi, noteName,
  };
}
