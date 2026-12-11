/**
 * Opening an ONNX Runtime session without falling over on a busy machine.
 *
 * Windows never over-commits memory: once RAM and the page file are spoken
 * for, a request is refused outright, and ONNX Runtime reports it as
 * "Exception during initialization: bad allocation". The defaults make that
 * likely with big networks: a memory pool that grows in large blocks, every
 * weight held in one contiguous block, and a second, pre-packed copy of the
 * weights for speed. So a session that cannot be opened is tried again on
 * the processor with all three turned off, which needs far less memory and
 * costs some speed. A file that is not a model at all, which is what a
 * cut-off download leaves, is deleted so the next run fetches it again.
 */
const fs = require('fs');

const OUT_OF_MEMORY = /bad[ _]alloc|bad allocation|out of memory|E_OUTOFMEMORY|0x8007000E|failed to allocate|not enough memory|insufficient memory/i;
const DAMAGED = /protobuf parsing failed|INVALID_PROTOBUF|load model from .* failed|failed to load model|invalid model|no graph was found/i;

class ModelMemoryError extends Error {
  constructor(cause) {
    super('Easy Stems could not get enough memory to load the separation model. '
      + 'Close other programs, web browsers especially, and try again. '
      + 'If it keeps happening, turn HD off in Settings: the standard models need far less memory.');
    this.code = 'MODEL_OUT_OF_MEMORY';
    this.cause = cause;
  }
}

class ModelDamagedError extends Error {
  constructor(cause) {
    super('The separation model on this computer was damaged, most likely by an interrupted download. '
      + 'It has been removed. Separate the song again and Easy Stems will download a fresh copy.');
    this.code = 'MODEL_DAMAGED';
    this.cause = cause;
  }
}

const messageOf = error => String(error?.message || error || '');
const isOutOfMemory = error => OUT_OF_MEMORY.test(messageOf(error));
const isDamaged = error => DAMAGED.test(messageOf(error));

/** The same options on the processor alone. */
function processorOptions(options) {
  return { ...options, executionProviders: ['cpu'] };
}

/** The processor, with everything that trades memory for speed turned off. */
function leanOptions(options) {
  const extra = options.extra || {};
  return {
    ...options,
    executionProviders: ['cpu'],
    enableCpuMemArena: false,
    enableMemPattern: false,
    extra: {
      ...extra,
      session: {
        ...(extra.session || {}),
        // Each weight in its own allocation rather than one block for all.
        'session.use_device_allocator_for_initializers': '1',
        // No second, pre-packed copy of the weights.
        'session.disable_prepacking': '1',
      },
    },
  };
}

/**
 * Open `modelPath`, falling back as far as it takes: the device asked for,
 * then the processor, then the processor in low-memory mode. Resolves with
 * the session and the device it ended up on.
 */
async function openSession(modelPath, options, { ort = require('onnxruntime-node'), onFallback } = {}) {
  const wanted = options.executionProviders?.[0] || 'cpu';
  const attempts = [{ options, provider: wanted, lean: false }];
  if (wanted !== 'cpu') attempts.push({ options: processorOptions(options), provider: 'cpu', lean: false });
  attempts.push({ options: leanOptions(options), provider: 'cpu', lean: true });

  let last;
  for (let i = 0; i < attempts.length; i += 1) {
    const attempt = attempts[i];
    // Only a refused allocation earns the low-memory retry; any other error
    // on the processor is a real one and is reported as it is.
    if (attempt.lean && !isOutOfMemory(last)) break;
    try {
      const session = await ort.InferenceSession.create(modelPath, attempt.options);
      return { session, provider: attempt.provider, lean: attempt.lean };
    } catch (error) {
      last = error;
      if (isDamaged(error)) {
        try { fs.rmSync(modelPath, { force: true }); } catch { /* reported either way */ }
        throw new ModelDamagedError(error);
      }
      onFallback?.(error, attempt);
    }
  }
  if (isOutOfMemory(last)) throw new ModelMemoryError(last);
  throw last;
}

/** Let a session's memory go; safe to call on nothing. */
async function releaseSession(session) {
  try { await session?.release?.(); } catch { /* already gone */ }
}

module.exports = { openSession, releaseSession, leanOptions, isOutOfMemory, isDamaged, ModelMemoryError, ModelDamagedError };
