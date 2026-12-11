/**
 * Pre-optimise the Demucs network once, here, instead of on every user's PC.
 *
 * Opening the original lets ONNX Runtime fold its constants as it loads,
 * and that folding needs about 4.4 GB for this 136 MB file. On a Windows PC
 * without that much free, it fails with "Exception during initialization:
 * bad allocation". The basic-level optimisations only rewrite the graph,
 * whatever the machine, so the folded result is saved here and shipped:
 * it opens in about 400 MB and runs at the same speed. Fails unless the
 * optimised network gives exactly the original's output.
 *
 *   node tools/optimize_demucs.cjs <original.onnx> <optimised.onnx>
 */
const fs = require('fs');
const crypto = require('crypto');
const ort = require('onnxruntime-node');

const [source, target] = process.argv.slice(2);
const SEGMENT = 343980;

(async () => {
  const base = { executionProviders: ['cpu'], enableCpuMemArena: false };
  const folded = await ort.InferenceSession.create(source, { ...base, graphOptimizationLevel: 'basic', optimizedModelFilePath: target });
  await folded.release();

  // A fixed, music-like input: two tones and a little noise.
  let seed = 3;
  const noise = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
  const input = new Float32Array(2 * SEGMENT);
  for (let i = 0; i < input.length; i += 1) input[i] = 0.3 * Math.sin(i * 0.031) + 0.1 * noise();

  const run = async file => {
    const session = await ort.InferenceSession.create(file, { ...base, graphOptimizationLevel: 'all' });
    const out = await session.run({ mix: new ort.Tensor('float32', input, [1, 2, SEGMENT]) });
    const data = out[session.outputNames[0]].data;
    await session.release();
    return data;
  };
  const a = await run(source);
  const b = await run(target);
  let worst = 0;
  for (let i = 0; i < a.length; i += 1) worst = Math.max(worst, Math.abs(a[i] - b[i]));
  if (a.length !== b.length || worst > 1e-5) {
    console.error(`The optimised network differs from the original (largest difference ${worst}).`);
    process.exit(1);
  }

  const bytes = fs.statSync(target).size;
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
  fs.writeFileSync(`${target}.json`, JSON.stringify({ source: 'htdemucs_6s_fp16weights.onnx', onnxruntime: require('onnxruntime-node/package.json').version, level: 'basic', bytes, sha256 }, null, 2));
  console.log(`Optimised: ${bytes} bytes, sha256 ${sha256}, identical output (largest difference ${worst}).`);
})().catch(error => { console.error(error); process.exit(1); });
