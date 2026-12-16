/**
 * Pure audio arithmetic, shared by the page and its worker: no DOM, no
 * Web Audio, nothing but typed arrays in and out. The heavy loops over
 * whole songs live here so the worker can run them off the main thread.
 */

const RATE = 44100;

const dbToGain = db => 10 ** (db / 20);

/** Interleaved 16-bit stereo (as the stems are stored) to two float channels. */
function int16ToChannels(samples) {
  const frames = Math.floor(samples.length / 2);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    left[i] = samples[i * 2] / 32768;
    right[i] = samples[i * 2 + 1] / 32768;
  }
  return [left, right];
}

/** Sum float stereo parts, each at its own linear gain. */
function mixChannels(parts) {
  const frames = parts.length ? parts[0].left.length : 0;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  parts.forEach(({ left: l, right: r, gain }) => {
    for (let i = 0; i < frames; i += 1) {
      left[i] += l[i] * gain;
      right[i] += r[i] * gain;
    }
  });
  return [left, right];
}

/** Peak level per bucket, 0..1, from a float channel. */
function peaksOfChannel(data, buckets) {
  const out = new Float32Array(buckets);
  const per = Math.max(1, data.length / buckets);
  for (let b = 0; b < buckets; b += 1) {
    const start = Math.floor(b * per);
    const end = Math.min(data.length, Math.floor((b + 1) * per));
    let peak = 0;
    for (let i = start; i < end; i += 1) { const v = Math.abs(data[i]); if (v > peak) peak = v; }
    out[b] = peak;
  }
  return out;
}

/** An empty waveform: lowest and highest sample, RMS and a full-scale flag per bucket. */
function emptyLevels(buckets) {
  return { min: new Float32Array(buckets), max: new Float32Array(buckets), rms: new Float32Array(buckets), clip: new Uint8Array(buckets) };
}

/**
 * Waveform levels read from every sample, never a skip-sampled subset. Each
 * bucket keeps the lowest and highest sample of both channels, the RMS and
 * whether anything reached full scale. `sources` ([{ left, right, gain }])
 * are summed first, so a mix's waveform is the real mix. Buckets `from` to
 * `to` are filled into `out`, so long jobs can be done a slice at a time.
 */
function levelsOfMix(sources, buckets, out = emptyLevels(buckets), from = 0, to = buckets) {
  const length = sources.reduce((n, s) => Math.max(n, s.left.length), 0);
  const per = length / buckets;
  for (let b = from; b < to; b += 1) {
    const start = Math.floor(b * per);
    const end = Math.min(length, Math.max(start + 1, Math.floor((b + 1) * per)));
    let lo = 0, hi = 0, sum = 0, clip = 0;
    for (let i = start; i < end; i += 1) {
      let l = 0, r = 0;
      for (const s of sources) { l += (s.left[i] || 0) * s.gain; r += (s.right[i] || 0) * s.gain; }
      if (l < lo) lo = l; if (l > hi) hi = l;
      if (r < lo) lo = r; if (r > hi) hi = r;
      sum += l * l + r * r;
    }
    if (hi >= 0.9999 || lo <= -0.9999) clip = 1;
    out.min[b] = lo; out.max[b] = hi; out.clip[b] = clip;
    out.rms[b] = Math.sqrt(sum / Math.max(1, 2 * (end - start)));
  }
  return out;
}

/** Waveform levels of one stereo signal. */
function levelsOfStereo(left, right, buckets) {
  return levelsOfMix([{ left, right, gain: 1 }], buckets);
}

/** The louder of two channels, per bucket. */
function peaksOfStereo(left, right, buckets) {
  const a = peaksOfChannel(left, buckets);
  const b = peaksOfChannel(right, buckets);
  for (let i = 0; i < buckets; i += 1) if (b[i] > a[i]) a[i] = b[i];
  return a;
}

/** Encode float stereo as a PCM WAV, 16 or 24 bits per sample. */
function encodeWav(left, right, rate = RATE, bits = 16) {
  const channels = 2;
  const frames = left.length;
  const bytesPer = bits / 8;
  const blockAlign = channels * bytesPer;
  const dataBytes = frames * blockAlign;
  const out = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(out);
  const writeString = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeString(0, 'RIFF'); view.setUint32(4, 36 + dataBytes, true); writeString(8, 'WAVE');
  writeString(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, channels, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * blockAlign, true);
  view.setUint16(32, blockAlign, true); view.setUint16(34, bits, true);
  writeString(36, 'data'); view.setUint32(40, dataBytes, true);

  if (bits === 24) {
    const bytes = new Uint8Array(out, 44);
    const max = 8388607;
    let p = 0;
    const put = value => {
      const v = Math.max(-8388608, Math.min(max, Math.round(value * max)));
      bytes[p++] = v & 0xff;
      bytes[p++] = (v >> 8) & 0xff;
      bytes[p++] = (v >> 16) & 0xff;
    };
    for (let i = 0; i < frames; i += 1) { put(left[i]); put(right[i]); }
  } else {
    const pcm = new Int16Array(out, 44, frames * 2);
    for (let i = 0; i < frames; i += 1) {
      pcm[i * 2] = Math.max(-32768, Math.min(32767, Math.round(left[i] * 32767)));
      pcm[i * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round(right[i] * 32767)));
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * FLAC: lossless, about half the size of a WAV. Fixed linear predictors
 * (orders 0 to 4, the best per channel per block), stereo coded as
 * left/right or mid/side, whichever is smaller, and Rice-coded residuals.
 * ------------------------------------------------------------------ */
class BitWriter {
  constructor(bytes = 1 << 20) { this.buf = new Uint8Array(bytes); this.pos = 0; this.acc = 0; this.n = 0; }
  ensure(extra) {
    if (this.pos + extra + 8 <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.pos + extra + 1024));
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }
  /** Up to 24 bits at a time. */
  write(value, bits) {
    if (!bits) return;
    this.acc = ((this.acc << bits) | (value & ((1 << bits) - 1))) >>> 0;
    this.n += bits;
    if (this.pos + 8 > this.buf.length) this.ensure(8);
    while (this.n >= 8) {
      this.n -= 8;
      this.buf[this.pos++] = (this.acc >>> this.n) & 0xff;
    }
    this.acc &= (1 << this.n) - 1;
  }
  writeBig(value, bits) { // up to 48 bits, positive
    if (bits > 24) { this.write(Math.floor(value / 2 ** (bits - 24)), 24); this.write(value % 2 ** (bits - 24), bits - 24); } else this.write(value, bits);
  }
  writeSigned(value, bits) { this.write(value < 0 ? value + 2 ** bits : value, bits); }
  unary(zeros) { // `zeros` zeros then a one
    while (zeros >= 24) { this.write(0, 24); zeros -= 24; }
    this.write(1, zeros + 1);
  }
  align() { if (this.n) this.write(0, 8 - this.n); }
  bytes() { return this.buf.subarray(0, this.pos); }
}

const CRC8 = new Uint8Array(256);
const CRC16 = new Uint16Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let j = 0; j < 8; j += 1) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  CRC8[i] = c;
  let d = i << 8;
  for (let j = 0; j < 8; j += 1) d = d & 0x8000 ? ((d << 1) ^ 0x8005) & 0xffff : (d << 1) & 0xffff;
  CRC16[i] = d;
}
const crc8 = (bytes, from, to) => { let c = 0; for (let i = from; i < to; i += 1) c = CRC8[c ^ bytes[i]]; return c; };
const crc16 = (bytes, from, to) => { let c = 0; for (let i = from; i < to; i += 1) c = ((c << 8) & 0xffff) ^ CRC16[(c >> 8) ^ bytes[i]]; return c; };

/** Residual of a fixed predictor of the given order, written into `out`. */
function fixedResidual(x, order, out) {
  const n = x.length;
  for (let i = order; i < n; i += 1) {
    switch (order) {
      case 0: out[i] = x[i]; break;
      case 1: out[i] = x[i] - x[i - 1]; break;
      case 2: out[i] = x[i] - 2 * x[i - 1] + x[i - 2]; break;
      case 3: out[i] = x[i] - 3 * x[i - 1] + 3 * x[i - 2] - x[i - 3]; break;
      default: out[i] = x[i] - 4 * x[i - 1] + 6 * x[i - 2] - 4 * x[i - 3] + x[i - 4];
    }
  }
}

/** The best Rice parameter for a sum of folded residuals, and its cost in bits. */
function riceFor(sum, count) {
  let k = 0;
  if (count > 0) { const mean = sum / count; while (k < 30 && (1 << (k + 1)) <= mean) k += 1; }
  return { k, bits: count * (k + 1) + Math.floor(sum / 2 ** k) };
}

/**
 * Plan one subframe: the cheapest fixed order and partitioning, as a cost.
 * Each order's residual is summed once into the finest partitions; coarser
 * partitionings are those sums added in pairs.
 */
function planSubframe(x, scratch) {
  const n = x.length;
  let best = null;
  let finest = 6;
  while (finest > 0 && n % (1 << finest)) finest -= 1;
  for (let order = 0; order <= Math.min(4, n - 1); order += 1) {
    fixedResidual(x, order, scratch);
    let parts = 1 << finest;
    const size = n / parts;
    let sums = new Float64Array(parts);
    let counts = new Float64Array(parts);
    for (let q = 0; q < parts; q += 1) {
      const from = q === 0 ? order : q * size;
      let sum = 0;
      for (let i = from; i < (q + 1) * size; i += 1) { const v = scratch[i]; sum += v < 0 ? -2 * v - 1 : 2 * v; }
      sums[q] = sum;
      counts[q] = (q + 1) * size - from;
    }
    for (let p = finest; p >= 0; p -= 1) {
      if (n / (1 << p) > order) {
        let bits = 0;
        const ks = [];
        for (let q = 0; q < parts; q += 1) { const { k, bits: cost } = riceFor(sums[q], counts[q]); ks.push(k); bits += cost + 5; }
        if (!best || bits < best.bits) best = { order, partition: p, ks, bits };
      }
      if (p === 0) break;
      parts >>= 1;
      const s2 = new Float64Array(parts); const c2 = new Float64Array(parts);
      for (let q = 0; q < parts; q += 1) { s2[q] = sums[2 * q] + sums[2 * q + 1]; c2[q] = counts[2 * q] + counts[2 * q + 1]; }
      sums = s2; counts = c2;
    }
  }
  return best;
}

function writeSubframe(w, x, bps, plan, scratch) {
  const { order, partition, ks } = plan;
  // Fixed predictor subframe: header 0 001xxx 0.
  w.write(0, 1);
  w.write(0b001000 | order, 6);
  w.write(0, 1);
  for (let i = 0; i < order; i += 1) w.writeSigned(x[i], bps);
  fixedResidual(x, order, scratch);
  const escape = ks.some(k => k > 14);
  w.write(escape ? 1 : 0, 2); // Rice or Rice2
  w.write(partition, 4);
  const n = x.length;
  const size = n >> partition;
  for (let q = 0; q < ks.length; q += 1) {
    const k = ks[q];
    w.write(k, escape ? 5 : 4);
    const from = q === 0 ? order : q * size;
    for (let i = from; i < (q + 1) * size; i += 1) {
      const v = scratch[i];
      const u = v < 0 ? -2 * v - 1 : 2 * v;
      w.unary(Math.floor(u / 2 ** k));
      if (k) w.write(u % 2 ** k, k);
    }
  }
}

function encodeFlac(left, right, rate = RATE, bits = 16) {
  const frames = left.length;
  const blockSize = 4096;
  const max = bits === 24 ? 8388607 : 32767;
  const toInt = data => {
    const out = new Int32Array(data.length);
    for (let i = 0; i < data.length; i += 1) out[i] = Math.max(-max - 1, Math.min(max, Math.round(data[i] * max)));
    return out;
  };
  const L = toInt(left);
  const R = toInt(right);
  const w = new BitWriter(Math.max(1 << 16, Math.floor(frames * bits / 8 * 2 * 0.7)));

  // Stream header and STREAMINFO (the MD5 is left as zeros: "not computed").
  w.write(0x664c, 16); w.write(0x6143, 16); // "fLaC"
  w.write(1, 1); w.write(0, 7); w.write(34, 24);
  w.write(blockSize, 16); w.write(blockSize, 16);
  w.write(0, 24); w.write(0, 24); // min/max frame size unknown
  w.write(rate, 20); w.write(1, 3); w.write(bits - 1, 5);
  w.writeBig(frames, 36);
  for (let i = 0; i < 16; i += 1) w.write(0, 8);

  const rateCode = rate === 44100 ? 9 : rate === 48000 ? 10 : 0;
  const sizeCode = bits === 24 ? 6 : 4;
  const scratch = new Int32Array(blockSize);
  const mid = new Int32Array(blockSize);
  const side = new Int32Array(blockSize);
  let frameNumber = 0;
  for (let start = 0; start < frames; start += blockSize, frameNumber += 1) {
    const n = Math.min(blockSize, frames - start);
    const l = L.subarray(start, start + n);
    const r = R.subarray(start, start + n);
    const m = mid.subarray(0, n);
    const sd = side.subarray(0, n);
    for (let i = 0; i < n; i += 1) { sd[i] = l[i] - r[i]; m[i] = (l[i] + r[i]) >> 1; }
    const pl = planSubframe(l, scratch);
    const pr = planSubframe(r, scratch);
    const pm = planSubframe(m, scratch);
    const ps = planSubframe(sd, scratch);
    const options = [
      { code: 1, a: [l, bits, pl], b: [r, bits, pr], cost: pl.bits + pr.bits },
      { code: 8, a: [l, bits, pl], b: [sd, bits + 1, ps], cost: pl.bits + ps.bits },
      { code: 9, a: [sd, bits + 1, ps], b: [r, bits, pr], cost: ps.bits + pr.bits },
      { code: 10, a: [m, bits, pm], b: [sd, bits + 1, ps], cost: pm.bits + ps.bits },
    ];
    const choice = options.reduce((a, b) => (b.cost < a.cost ? b : a));

    const headerStart = w.pos;
    w.write(0b11111111111110, 14); w.write(0, 1); w.write(0, 1); // sync, reserved, fixed block size
    const custom = n !== blockSize;
    w.write(custom ? 7 : 12, 4);
    w.write(rateCode, 4);
    w.write(choice.code, 4);
    w.write(sizeCode, 3); w.write(0, 1);
    // The frame number, UTF-8 style.
    if (frameNumber < 0x80) w.write(frameNumber, 8);
    else if (frameNumber < 0x800) { w.write(0xc0 | (frameNumber >> 6), 8); w.write(0x80 | (frameNumber & 0x3f), 8); }
    else if (frameNumber < 0x10000) { w.write(0xe0 | (frameNumber >> 12), 8); w.write(0x80 | ((frameNumber >> 6) & 0x3f), 8); w.write(0x80 | (frameNumber & 0x3f), 8); }
    else { w.write(0xf0 | (frameNumber >> 18), 8); w.write(0x80 | ((frameNumber >> 12) & 0x3f), 8); w.write(0x80 | ((frameNumber >> 6) & 0x3f), 8); w.write(0x80 | (frameNumber & 0x3f), 8); }
    if (custom) w.write(n - 1, 16);
    w.write(crc8(w.buf, headerStart, w.pos), 8);
    writeSubframe(w, choice.a[0], choice.a[1], choice.a[2], scratch);
    writeSubframe(w, choice.b[0], choice.b[1], choice.b[2], scratch);
    w.align();
    w.write(crc16(w.buf, headerStart, w.pos), 16);
  }
  return w.bytes().slice().buffer;
}

if (typeof module !== 'undefined') module.exports = { RATE, dbToGain, int16ToChannels, mixChannels, peaksOfChannel, peaksOfStereo, emptyLevels, levelsOfMix, levelsOfStereo, encodeWav, encodeFlac };
