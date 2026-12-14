/**
 * The page's own worker: turns stem files into float channels and
 * waveforms, mixes stems for export, and encodes WAV, FLAC and MP3 — the
 * loops over forty million samples that would otherwise freeze the window.
 */
importScripts('audio-core.js');

let lame = null;
/** LAME, loaded the first time an MP3 is asked for. */
function mp3Encoder() {
  if (!lame) { importScripts('vendor/lame.min.js'); lame = self.lamejs; }
  return lame;
}

function encodeMp3(left, right, rate, kbps) {
  const { Mp3Encoder } = mp3Encoder();
  const encoder = new Mp3Encoder(2, rate, kbps);
  const toInt16 = data => {
    const out = new Int16Array(data.length);
    for (let i = 0; i < data.length; i += 1) out[i] = Math.max(-32768, Math.min(32767, Math.round(data[i] * 32767)));
    return out;
  };
  const l = toInt16(left);
  const r = toInt16(right);
  const chunks = [];
  let size = 0;
  const block = 1152 * 16;
  for (let i = 0; i < l.length; i += block) {
    const chunk = encoder.encodeBuffer(l.subarray(i, i + block), r.subarray(i, i + block));
    if (chunk.length) { chunks.push(chunk); size += chunk.length; }
  }
  const tail = encoder.flush();
  if (tail.length) { chunks.push(tail); size += tail.length; }
  const out = new Uint8Array(size);
  let at = 0;
  chunks.forEach(chunk => { out.set(chunk, at); at += chunk.length; });
  return out.buffer;
}

/** The level a stem sits at: its RMS, and the loudest it gets, in dBFS. */
function levelOf(left, right) {
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < left.length; i += 1) {
    const v = (left[i] + right[i]) * 0.5;
    sum += v * v;
    const a = Math.abs(v);
    if (a > peak) peak = a;
  }
  const rms = Math.sqrt(sum / Math.max(1, left.length));
  return { rmsDb: 20 * Math.log10(Math.max(1e-9, rms)), peakDb: 20 * Math.log10(Math.max(1e-9, peak)) };
}

self.onmessage = ({ data }) => {
  const { id, type } = data;
  try {
    if (type === 'decode') {
      // Past the 44-byte header, a WAV of this kind is nothing but samples.
      const samples = new Int16Array(data.bytes, 44, Math.floor((data.bytes.byteLength - 44) / 2));
      const [left, right] = int16ToChannels(samples);
      const wave = levelsOfStereo(left, right, data.waveBuckets);
      const songWave = levelsOfStereo(left, right, data.songBuckets);
      const level = levelOf(left, right);
      self.postMessage({ id, result: { left, right, wave, songWave, level } },
        [left.buffer, right.buffer, wave.peak.buffer, wave.rms.buffer, songWave.peak.buffer, songWave.rms.buffer]);
      return;
    }
    if (type === 'mix') {
      const [left, right] = mixChannels(data.parts);
      self.postMessage({ id, result: { left, right } }, [left.buffer, right.buffer]);
      return;
    }
    if (type === 'encode') {
      const format = data.format || 'wav';
      let bytes;
      if (format === 'flac') bytes = encodeFlac(data.left, data.right, data.rate, data.bits);
      else if (format === 'mp3') bytes = encodeMp3(data.left, data.right, data.rate, data.kbps || 320);
      else bytes = encodeWav(data.left, data.right, data.rate, data.bits);
      self.postMessage({ id, result: bytes }, [bytes]);
      return;
    }
    throw new Error(`Unknown job: ${type}`);
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};
