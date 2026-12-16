/**
 * Everything to do with sound in the page: playing a buffer, mixing stems
 * back together, encoding a WAV, drawing a waveform, and finding a song's
 * cover art. No DOM in here; app.js owns that.
 */

/* ------------------------------------------------------------------ *
 * The player: any number of tracks of the same length, played in lock-step.
 *
 * Every stem is its own source feeding its own gain node, so switching a
 * stem off, soloing one, or riding its level is a gain change on a running
 * graph — instant, click-free, and never a restart. Only seeking restarts
 * the sources, and it starts them all at the same clock tick so they can
 * never drift apart.
 *
 * Practice: the sources play faster or slower (which also moves their
 * pitch), and one pitch shifter on the mix puts the pitch back where it was
 * and then where it was asked to go. Unchanged, the shifter is left out of
 * the path entirely, so the song plays untouched. A loop is the sources' own
 * looping; the metronome and count-in are clicks scheduled on the same clock.
 * ------------------------------------------------------------------ */
class Player {
  constructor() {
    this.ctx = null;
    this.master = null;
    /** Where every track meets: straight to the master, or through the shifter. */
    this.bus = null;
    this.stretch = null;
    this.stretchLatency = 0;
    this.stretching = false;
    /** [{ id, buffer, gain (linear), node (GainNode|null), source (AudioBufferSourceNode|null) }] */
    this.tracks = [];
    this.duration = 0;
    this.playing = false;
    this.startedAtCtxTime = 0;
    this.startOffset = 0;
    /** The shifter's delay, for the run under way: what's heard lags the sources by this. */
    this.runLatency = 0;
    this.volume = 0.8;
    this.generation = 0;
    this.listeners = new Set();
    /** Practice. */
    this.rate = 1;
    this.semitones = 0;
    this.loop = { on: false, a: 0, b: 0 };
    /** The beat grid, for the metronome and count-in: song seconds, and which beat starts bar one. */
    this.grid = { beats: [], downbeat: 0, bpm: 0 };
    this.metronome = false;
    this.metronomeLevel = 0.7;
    this.countInBars = 0;
    this.clickTimer = 0;
    this.clickSources = [];
    this.clickedUntil = 0;
    this.clickBuffers = null;
  }

  ensure() {
    // A player, not an instrument: a bigger buffer costs a few milliseconds
    // of latency nobody notices and rides out a busy processor without
    // dropping out.
    this.ctx ??= new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' });
    if (!this.master) {
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(this.ctx.destination);
      this.bus = this.ctx.createGain();
      this.bus.connect(this.master);
      this.clickGain = this.ctx.createGain();
      this.clickGain.gain.value = this.metronomeLevel;
      this.clickGain.connect(this.master);
    }
    return this.ctx;
  }

  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  notify() { this.listeners.forEach(fn => fn()); }

  get loaded() { return this.tracks.length > 0; }

  /** True while the count-in clicks are playing and the song hasn't started. */
  get countingIn() {
    return this.playing && this.ctx && this.ctx.currentTime < this.startedAtCtxTime + this.runLatency;
  }

  /** Where the song is, as heard: the sources' place, less the shifter's delay, folded into the loop. */
  get position() {
    if (!this.playing || !this.ctx) return this.startOffset;
    const elapsed = this.ctx.currentTime - this.startedAtCtxTime - this.runLatency;
    if (elapsed <= 0) return this.startOffset;
    return this.fold(this.startOffset + elapsed * this.rate);
  }

  /** A straight-line position, brought back inside the loop if it has run past the end. */
  fold(at) {
    const { on, a, b } = this.loop;
    if (on && b - a > 0.05 && this.startOffset < b && at >= b) at = a + ((at - b) % (b - a));
    return Math.max(0, Math.min(this.duration, at));
  }

  /** One buffer, from the top: a song just opened. */
  load(buffer) {
    this.stopSources();
    this.tracks = buffer ? [{ id: 'song', buffer, gain: 1, node: null, source: null }] : [];
    this.duration = buffer ? buffer.duration : 0;
    this.playing = false;
    this.startOffset = 0;
    this.loop = { on: false, a: 0, b: 0 };
    this.grid = { beats: [], downbeat: 0, bpm: 0 };
    this.notify();
  }

  /** Nothing loaded at all. */
  unload() { this.load(null); }

  /**
   * Swap in a new set of tracks for the same song — the stems arriving while
   * the original was playing, say — keeping the playhead and play state.
   * @param {Array<{id: string, buffer: AudioBuffer, gain?: number}>} tracks
   */
  setTracks(tracks) {
    const at = this.position;
    const wasPlaying = this.playing;
    this.stopSources();
    this.tracks = tracks.map(track => ({ id: track.id, buffer: track.buffer, gain: track.gain ?? 1, node: null, source: null }));
    this.duration = this.tracks.reduce((max, track) => Math.max(max, track.buffer.duration), 0);
    this.startOffset = Math.min(at, this.duration);
    this.playing = false;
    if (wasPlaying) this.startSources();
    else this.notify();
  }

  /** A track's level, taking effect over a few milliseconds so it never clicks. */
  setTrackGain(id, gain) {
    const track = this.tracks.find(item => item.id === id);
    if (!track) return;
    track.gain = Math.max(0, gain);
    if (track.node && this.ctx) {
      const now = this.ctx.currentTime;
      track.node.gain.cancelScheduledValues(now);
      track.node.gain.setValueAtTime(track.node.gain.value, now);
      track.node.gain.linearRampToValueAtTime(track.gain, now + 0.02);
    }
  }

  /** Several at once; ids not named are left as they are. */
  setGains(gains) {
    Object.entries(gains).forEach(([id, gain]) => this.setTrackGain(id, gain));
  }

  async play() {
    if (!this.loaded || this.playing) return;
    // The context is only ever made here, on a click, so the browser never
    // holds it suspended; and if it was, it is woken before anything starts.
    this.ensure();
    const generation = this.generation;
    if (this.ctx.state === 'suspended') {
      try { await this.ctx.resume(); } catch { /* the start below will tell */ }
    }
    await this.route();
    // Something else (a seek, a stop) happened while the context woke.
    if (generation !== this.generation || this.playing) return;
    if (this.startOffset >= this.duration - 0.01) this.startOffset = this.loop.on ? this.loop.a : 0;
    if (this.countInBars > 0 && this.grid.bpm > 0) {
      // Back to the start of the bar, then a bar (or two) of clicks to lead in.
      this.startOffset = this.barStartBefore(this.startOffset);
      const beat = 60 / (this.grid.bpm * this.rate);
      const clicks = 4 * this.countInBars;
      const first = this.ctx.currentTime + 0.08;
      for (let i = 0; i < clicks; i += 1) this.click(first + i * beat, i % 4 === 0);
      this.startSources(first + clicks * beat - this.stretchDelay() - this.ctx.currentTime);
      return;
    }
    this.startSources();
  }

  pause() {
    if (!this.playing) return;
    this.startOffset = this.position;
    this.stopSources();
    this.playing = false;
    this.notify();
  }

  stop() {
    this.stopSources();
    this.playing = false;
    this.startOffset = this.loop.on ? this.loop.a : 0;
    this.notify();
  }

  seek(seconds) {
    const clamped = Math.max(0, Math.min(this.duration, seconds));
    // Going past the loop's end means leaving it.
    if (this.loop.on && clamped >= this.loop.b) this.loop = { ...this.loop, on: false };
    const wasPlaying = this.playing;
    this.stopSources();
    this.playing = false;
    this.startOffset = clamped;
    if (wasPlaying && clamped < this.duration - 0.01) this.startSources();
    else this.notify();
  }

  setVolume(value) {
    this.volume = Math.max(0, Math.min(1, value));
    if (this.master && this.ctx) {
      const now = this.ctx.currentTime;
      this.master.gain.cancelScheduledValues(now);
      this.master.gain.setValueAtTime(this.master.gain.value, now);
      this.master.gain.linearRampToValueAtTime(this.volume, now + 0.02);
    }
  }

  /* ---------------------------------------------------------------- practice */

  /** The shifter's delay if it is in the path, else nothing. */
  stretchDelay() { return this.stretching ? this.stretchLatency : 0; }

  /** What the shifter has to do: undo the speed's pitch change, then add the asked-for one. */
  shiftNeeded() { return this.semitones - 12 * Math.log2(this.rate); }

  /** Put the shifter in the path when something needs shifting, and take it out when nothing does. */
  async route() {
    this.ensure();
    const want = Math.abs(this.shiftNeeded()) > 1e-6;
    if (want && !this.stretch) {
      this.stretch = await SignalsmithStretch(this.ctx);
      this.stretch.connect(this.master);
      this.stretchLatency = Number(await this.stretch.latency()) || 0;
      this.stretch.start();
    }
    if (want) this.stretch.schedule({ semitones: this.shiftNeeded() });
    if (want !== this.stretching) {
      this.bus.disconnect();
      this.bus.connect(want ? this.stretch : this.master);
      this.stretching = want;
    }
  }

  /**
   * Speed (0.5 to 1.5) and key (semitones). A new speed restarts the sources
   * from where the song is; a new key alone is a change on the running shifter.
   */
  async setPractice({ rate = this.rate, semitones = this.semitones }) {
    rate = Math.max(0.5, Math.min(1.5, rate));
    const rateChanged = Math.abs(rate - this.rate) > 1e-6;
    const wasStretching = this.stretching;
    this.rate = rate;
    this.semitones = semitones;
    if (!this.ctx) { this.notify(); return; }
    const wasPlaying = this.playing;
    const at = this.position;
    if (wasPlaying && rateChanged) { this.stopSources(); this.playing = false; this.startOffset = at; }
    await this.route();
    if (wasPlaying && (rateChanged || wasStretching !== this.stretching)) {
      this.stopSources();
      this.playing = false;
      this.startOffset = at;
      this.startSources();
    } else this.notify();
  }

  /** Loop A to B, or not. Turning one on while outside it goes to its start. */
  setLoop(a, b, on = true) {
    const lo = Math.max(0, Math.min(a, b));
    const hi = Math.min(this.duration, Math.max(a, b));
    const at = this.position;
    this.loop = { on: on && hi - lo > 0.05, a: lo, b: hi };
    const wasPlaying = this.playing;
    this.stopSources();
    this.playing = false;
    this.startOffset = this.loop.on && (at < lo || at >= hi) ? lo : at;
    if (wasPlaying) this.startSources();
    else this.notify();
  }

  /** The beat grid the metronome and count-in follow. */
  setGrid(beats, downbeat, bpm) {
    this.grid = { beats: beats || [], downbeat: downbeat || 0, bpm: bpm || 0 };
    this.clickedUntil = 0;
  }

  setMetronome(on) {
    this.metronome = on;
    if (!on) this.cancelClicks();
    this.syncClickTimer();
  }

  setMetronomeLevel(level) {
    this.metronomeLevel = Math.max(0, Math.min(1, level));
    if (this.clickGain) this.clickGain.gain.value = this.metronomeLevel;
  }

  /** The start of the bar a moment falls in (or the beat, when bars aren't known). */
  barStartBefore(at) {
    const { beats, downbeat } = this.grid;
    if (!beats.length) return at;
    let index = 0;
    while (index + 1 < beats.length && beats[index + 1] <= at + 0.02) index += 1;
    // Back to the bar's first beat, if it's within a bar.
    let bar = index;
    while (bar > 0 && (bar - downbeat) % 4 !== 0) bar -= 1;
    const target = (bar - downbeat) % 4 === 0 ? beats[bar] : beats[index];
    return this.loop.on && target < this.loop.a ? this.loop.a : Math.min(at, target);
  }

  makeClicks() {
    if (this.clickBuffers) return this.clickBuffers;
    const make = (hz, length) => {
      const n = Math.round(this.ctx.sampleRate * length);
      const buffer = this.ctx.createBuffer(1, n, this.ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < n; i += 1) {
        const t = i / this.ctx.sampleRate;
        data[i] = Math.sin(2 * Math.PI * hz * t) * Math.exp(-t * 60) * 0.9;
      }
      return buffer;
    };
    this.clickBuffers = { accent: make(1760, 0.08), beat: make(1175, 0.06) };
    return this.clickBuffers;
  }

  click(when, accent) {
    this.ensure();
    const { accent: hi, beat: lo } = this.makeClicks();
    const source = this.ctx.createBufferSource();
    source.buffer = accent ? hi : lo;
    source.connect(this.clickGain);
    source.start(Math.max(this.ctx.currentTime, when));
    source.onended = () => { this.clickSources = this.clickSources.filter(item => item !== source); };
    this.clickSources.push(source);
  }

  cancelClicks() {
    this.clickSources.forEach(source => { try { source.onended = null; source.stop(); source.disconnect(); } catch { /* gone */ } });
    this.clickSources = [];
    this.clickedUntil = 0;
  }

  syncClickTimer() {
    const want = this.metronome && this.playing && this.grid.beats.length > 0;
    if (want && !this.clickTimer) this.clickTimer = window.setInterval(() => this.scheduleClicks(), 25);
    if (!want && this.clickTimer) { window.clearInterval(this.clickTimer); this.clickTimer = 0; }
  }

  /** Clicks for the beats due in the next tenth of a second or so, on the audio clock. */
  scheduleClicks() {
    if (!this.playing || !this.metronome || !this.ctx) return;
    const now = this.ctx.currentTime;
    const ahead = 0.15;
    const heardStart = this.startedAtCtxTime + this.runLatency;
    const from = Math.max(now, heardStart, this.clickedUntil);
    const to = now + ahead;
    if (to <= from) return;
    const { beats, downbeat } = this.grid;
    // Song time at a moment on the audio clock, straight-line and folded.
    const songAt = t => this.startOffset + (t - heardStart) * this.rate;
    const segments = [];
    const p0 = songAt(from);
    const p1 = songAt(to);
    const { on, a, b } = this.loop;
    if (on && b - a > 0.05 && this.startOffset < b) {
      // Walk the straight line in loop-sized pieces.
      let t = from;
      let p = p0;
      while (t < to) {
        const folded = this.fold(p);
        const untilEnd = (b - folded) / this.rate;
        const tEnd = Math.min(to, t + untilEnd);
        // Coming round to the loop's start, a beat a hair before it still counts.
        segments.push({ t, start: folded, end: folded + (tEnd - t) * this.rate, wrapped: t > from && Math.abs(folded - a) < 1e-6 });
        p += (tEnd - t) * this.rate;
        t = tEnd + 1e-9;
        if (tEnd >= to) break;
      }
    } else segments.push({ t: from, start: p0, end: p1 });
    segments.forEach(({ t, start, end, wrapped }) => {
      const early = wrapped ? 0.05 : 1e-6;
      for (let i = 0; i < beats.length; i += 1) {
        const beat = beats[i];
        if (beat < start - early || beat >= end) continue;
        this.click(t + Math.max(0, beat - start) / this.rate, (i - downbeat) % 4 === 0);
      }
    });
    this.clickedUntil = to;
  }

  /* ---------------------------------------------------------------- sources */

  /** Start every track at the current offset, all on the same clock tick. */
  startSources(delay = 0.03) {
    this.ensure();
    this.generation += 1;
    const generation = this.generation;
    // A hair in the future, so every source is scheduled before any begins.
    const when = this.ctx.currentTime + Math.max(0.03, delay);
    const offset = this.startOffset;
    const { on, a, b } = this.loop;
    const looping = on && b - a > 0.05 && offset < b;
    let longest = null;
    this.tracks.forEach(track => {
      const node = this.ctx.createGain();
      node.gain.value = track.gain;
      node.connect(this.bus);
      const source = this.ctx.createBufferSource();
      source.buffer = track.buffer;
      source.playbackRate.value = this.rate;
      if (looping) { source.loop = true; source.loopStart = a; source.loopEnd = b; }
      source.connect(node);
      if (offset < track.buffer.duration) source.start(when, offset);
      track.node = node;
      track.source = source;
      if (!longest || track.buffer.duration > longest.buffer.duration) longest = track;
    });
    if (longest?.source && !looping) {
      longest.source.onended = () => {
        if (generation !== this.generation || !this.playing) return;
        this.stopSources();
        this.playing = false;
        this.startOffset = this.duration;
        this.notify();
      };
    }
    this.startedAtCtxTime = when;
    this.runLatency = this.stretchDelay();
    this.clickedUntil = 0;
    this.playing = true;
    this.syncClickTimer();
    this.notify();
  }

  stopSources() {
    this.generation += 1;
    this.cancelClicks();
    this.tracks.forEach(track => {
      if (track.source) {
        try { track.source.onended = null; track.source.stop(); } catch { /* never started or already stopped */ }
        try { track.source.disconnect(); } catch { /* already gone */ }
      }
      if (track.node) { try { track.node.disconnect(); } catch { /* already gone */ } }
      track.source = null;
      track.node = null;
    });
    if (this.clickTimer) { window.clearInterval(this.clickTimer); this.clickTimer = 0; }
  }
}

/**
 * Render stems the way practice hears them — faster or slower, higher or
 * lower, and only the stretch between `from` and `to` — for export.
 * @param {Array<{buffer: AudioBuffer, gain: number}>} parts
 * @returns {Promise<[Float32Array, Float32Array]>} at the stems' own rate
 */
async function renderPracticeAudio(parts, { rate = 1, semitones = 0, from = 0, to = null }) {
  const sampleRate = parts[0].buffer.sampleRate;
  const end = to ?? parts[0].buffer.duration;
  const length = Math.max(0.05, end - from);
  const outSeconds = length / rate;
  const shift = semitones - 12 * Math.log2(rate);
  const shifting = Math.abs(shift) > 1e-6;
  const ctx = new OfflineAudioContext(2, Math.ceil((outSeconds + 1) * sampleRate), sampleRate);
  const bus = ctx.createGain();
  let latency = 0;
  if (shifting) {
    const stretch = await SignalsmithStretch(ctx);
    latency = Number(await stretch.latency()) || 0;
    bus.connect(stretch);
    stretch.connect(ctx.destination);
    stretch.schedule({ semitones: shift });
    stretch.start();
  } else bus.connect(ctx.destination);
  parts.forEach(({ buffer, gain }) => {
    const node = ctx.createGain();
    node.gain.value = gain;
    node.connect(bus);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    source.connect(node);
    source.start(0, from, length);
  });
  const rendered = await ctx.startRendering();
  const skip = Math.round(latency * sampleRate);
  const n = Math.round(outSeconds * sampleRate);
  return [rendered.getChannelData(0).slice(skip, skip + n), rendered.getChannelData(1).slice(skip, skip + n)];
}

/* ------------------------------------------------------------------ *
 * Buffers
 * ------------------------------------------------------------------ */

/** Needs no AudioContext, so a buffer can be built before the first click. */
function toAudioBuffer(channels, rate = RATE) {
  const buffer = new AudioBuffer({ numberOfChannels: 2, length: Math.max(1, channels[0].length), sampleRate: rate });
  channels.forEach((data, index) => buffer.copyToChannel(data, index));
  return buffer;
}

/** A buffer's channels as fresh float arrays, safe to hand to a worker. */
function channelsOf(buffer) {
  const left = new Float32Array(buffer.length);
  const right = new Float32Array(buffer.length);
  buffer.copyFromChannel(left, 0);
  buffer.copyFromChannel(right, buffer.numberOfChannels > 1 ? 1 : 0);
  return [left, right];
}

/** Decode a file without opening the live audio engine. */
async function decodeFile(bytes) {
  const scratch = new OfflineAudioContext(2, 1, RATE);
  return scratch.decodeAudioData(bytes);
}

/** Render a buffer at another sample rate, the way a DAW would. */
async function resample(buffer, rate) {
  if (buffer.sampleRate === rate) return buffer;
  const length = Math.ceil(buffer.duration * rate);
  const offline = new OfflineAudioContext(2, length, rate);
  const node = offline.createBufferSource();
  node.buffer = buffer;
  node.connect(offline.destination);
  node.start();
  return offline.startRendering();
}

/* ------------------------------------------------------------------ *
 * Waveforms
 * ------------------------------------------------------------------ */

/**
 * Size a canvas to its box in device pixels and hand back a clean 2D context
 * that draws in device pixels too, so every column lands on a whole pixel.
 */
function waveCanvas(canvas) {
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round((canvas.clientWidth || 300) * ratio));
  canvas.height = Math.max(1, Math.round((canvas.clientHeight || 44) * ratio));
  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  return { ctx, width: canvas.width, height: canvas.height };
}

/**
 * Combine the cached buckets into one column per pixel: the lowest and
 * highest sample of every bucket the column covers, RMS added as power, and
 * the full-scale flag if any bucket has it.
 */
function waveColumns(wave, columns) {
  const out = { min: new Float32Array(columns), max: new Float32Array(columns), rms: new Float32Array(columns), clip: new Uint8Array(columns) };
  const n = wave?.max?.length || 0;
  if (!n) return out;
  const per = n / columns;
  for (let c = 0; c < columns; c += 1) {
    const start = Math.floor(c * per);
    const end = Math.min(n, Math.max(start + 1, Math.floor((c + 1) * per)));
    let lo = 0, hi = 0, sum = 0, clip = 0;
    for (let i = start; i < end; i += 1) {
      if (wave.min[i] < lo) lo = wave.min[i];
      if (wave.max[i] > hi) hi = wave.max[i];
      sum += wave.rms[i] * wave.rms[i];
      clip |= wave.clip[i];
    }
    out.min[c] = lo; out.max[c] = hi; out.rms[c] = Math.sqrt(sum / (end - start)); out.clip[c] = clip;
  }
  return out;
}

/** A colour, or a left-to-right gradient when given two. */
function waveStyle(ctx, width, colour) {
  if (!Array.isArray(colour)) return colour;
  const gradient = ctx.createLinearGradient(0, 0, width, 0);
  gradient.addColorStop(0, colour[0]);
  gradient.addColorStop(1, colour[1]);
  return gradient;
}

/** A colour moved part of the way towards white. */
function waveLighter(ctx, colour, amount) {
  ctx.fillStyle = '#000';
  ctx.fillStyle = colour; // the canvas spells any CSS colour back as #rrggbb or rgba()
  const spelled = String(ctx.fillStyle);
  const parts = spelled.startsWith('#')
    ? [1, 3, 5].map(i => parseInt(spelled.slice(i, i + 2), 16))
    : (spelled.match(/[\d.]+/g) || [255, 255, 255]).slice(0, 3).map(Number);
  const [r, g, b] = parts.map(v => Math.round(v + (255 - v) * amount));
  return `rgb(${r},${g},${b})`;
}

const WAVE_CLIP = '#ff3b30';

/**
 * Draw a waveform the way a DAW does: one 1-pixel column per device pixel,
 * touching its neighbours, from the lowest to the highest sample in a lighter
 * tone, the RMS body over it in a darker tone, a faint zero line, and columns
 * that reach full scale in red. Full height is full scale; nothing is
 * stretched, curved or smoothed.
 */
function drawWaveform(canvas, wave, { envelope, body, zero, alpha = 1 }) {
  const { ctx, width, height } = waveCanvas(canvas);
  const half = height / 2;
  const y = v => Math.round(half - Math.max(-1, Math.min(1, v)) * half);
  const columns = waveColumns(wave, width);
  ctx.globalAlpha = alpha;
  if (zero) {
    ctx.fillStyle = zero;
    ctx.fillRect(0, Math.floor(half), width, 1);
  }
  const pass = (style, pick) => {
    ctx.fillStyle = style;
    for (let x = 0; x < width; x += 1) {
      const range = pick(x);
      if (!range) continue;
      const top = y(range[1]);
      ctx.fillRect(x, top, 1, Math.max(1, y(range[0]) - top));
    }
  };
  const { min, max, rms, clip } = columns;
  const heard = x => max[x] > 0 || min[x] < 0;
  pass(waveStyle(ctx, width, envelope), x => (heard(x) && !clip[x] ? [min[x], max[x]] : null));
  pass(WAVE_CLIP, x => (clip[x] ? [min[x], max[x]] : null));
  pass(waveStyle(ctx, width, body), x => (rms[x] > 0 ? [Math.max(-rms[x], min[x]), Math.min(rms[x], max[x])] : null));
  ctx.globalAlpha = 1;
}

/**
 * The song's waveform, drawn twice: dimmed, and bright in the blue-to-violet
 * of the app; the bright copy is revealed as the song plays.
 */
function drawSongWaveform(base, played, wave) {
  if (base) drawWaveform(base, wave, { envelope: '#94a3b8', body: '#5b6b82', zero: 'rgba(255,255,255,.10)', alpha: 0.6 });
  if (played) drawWaveform(played, wave, { envelope: ['#a8e3fb', '#dcbcfc'], body: ['#38bdf8', '#a855f7'] });
}

/** A stem's waveform in its own colour, dimmed and bright like the song's. */
function drawStemWave(base, played, wave, colour) {
  const ctx = (base || played)?.getContext('2d');
  if (!ctx) return;
  const envelope = waveLighter(ctx, colour, 0.45);
  if (base) drawWaveform(base, wave, { envelope, body: colour, zero: 'rgba(255,255,255,.08)', alpha: 0.4 });
  if (played) drawWaveform(played, wave, { envelope, body: colour });
}

/* ------------------------------------------------------------------ *
 * Cover art: the picture tucked into an MP3's ID3 tag, when there is one.
 * ------------------------------------------------------------------ */
function coverFromId3(bytes) {
  const view = new DataView(bytes);
  const u8 = new Uint8Array(bytes);
  if (u8.length < 10 || u8[0] !== 0x49 || u8[1] !== 0x44 || u8[2] !== 0x33) return null;
  const version = u8[3];
  const syncsafe = at => ((u8[at] & 0x7f) << 21) | ((u8[at + 1] & 0x7f) << 14) | ((u8[at + 2] & 0x7f) << 7) | (u8[at + 3] & 0x7f);
  const tagSize = syncsafe(6);
  let offset = 10;
  if (u8[5] & 0x40) offset += version === 4 ? syncsafe(10) : view.getUint32(10) + 4; // extended header
  const end = Math.min(u8.length, 10 + tagSize);
  while (offset + 10 <= end) {
    const id = String.fromCharCode(u8[offset], u8[offset + 1], u8[offset + 2], u8[offset + 3]);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const size = version === 4 ? syncsafe(offset + 4) : view.getUint32(offset + 4);
    const body = offset + 10;
    if (id === 'APIC' && size > 0) {
      let p = body;
      const encoding = u8[p]; p += 1;
      let mime = '';
      while (p < body + size && u8[p] !== 0) { mime += String.fromCharCode(u8[p]); p += 1; }
      p += 1; // mime terminator
      p += 1; // picture type
      // Description: null-terminated, two bytes wide for UTF-16 encodings.
      if (encoding === 1 || encoding === 2) {
        while (p + 1 < body + size && !(u8[p] === 0 && u8[p + 1] === 0)) p += 2;
        p += 2;
      } else {
        while (p < body + size && u8[p] !== 0) p += 1;
        p += 1;
      }
      if (p < body + size) {
        return new Blob([u8.subarray(p, body + size)], { type: mime || 'image/jpeg' });
      }
    }
    offset = body + size;
  }
  return null;
}

const formatTime = seconds => {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
};
