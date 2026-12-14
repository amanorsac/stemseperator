/**
 * Listening runs here, off the page's thread: tempo, beats, key and
 * chords for a song, and a stem's tune as MIDI.
 */
importScripts('analysis-core.js');

self.onmessage = ({ data }) => {
  const { id, type } = data;
  try {
    if (type === 'analyse') {
      self.postMessage({ id, result: analyse(data) });
      return;
    }
    if (type === 'midi') {
      const { notes, bytes } = stemToMidi(data.mono, data.kind, { bpm: data.bpm, name: data.name });
      self.postMessage({ id, result: { count: notes.length, bytes } }, [bytes]);
      return;
    }
    throw new Error(`Unknown job: ${type}`);
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};
