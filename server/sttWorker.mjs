import os from 'node:os';
import { parentPort, workerData } from 'node:worker_threads';

// Use up to 2 threads inside the isolated STT worker for smooth, low-latency live inference,
// while staying completely off the main Node.js 20ms telephony audio thread.
const optimalThreads = String(Math.max(1, Math.min(2, os.cpus().length || 1)));
process.env.OMP_NUM_THREADS = process.env.OMP_NUM_THREADS || optimalThreads;
process.env.ORT_NUM_THREADS = process.env.ORT_NUM_THREADS || optimalThreads;

const PRIMARY_MODEL = 'onnx-community/moonshine-tiny-ONNX';
const FALLBACK_MODEL = 'Xenova/whisper-tiny.en';

const HALLUCINATION_PATTERNS = [
  /^\[.*\]$/,
  /^\(.*\)$/,
  /^(blank[_\s-]?audio|silence|inaudible|unintelligible|music|static|beep|beeping|ringing|applause|laughter|sigh|cough|breathing|no speech)$/i,
  /^(thanks for watching|thank you for watching|please subscribe|subtitles by|amara\.org)\.?$/i,
];

function cleanTranscriptText(raw) {
  if (!raw) return '';
  let text = String(raw)
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[♪♫]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return '';
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }
  if (!text || text.length < 2) return '';
  if (!/[a-z0-9]/i.test(text)) return '';
  for (const rx of HALLUCINATION_PATTERNS) {
    if (rx.test(text)) return '';
  }

  // Strip runaway repetition loops (e.g., "the the the the the") that occasionally happen on noisy PSTN frames
  const words = text.split(/\s+/);
  if (words.length >= 5) {
    const collapsed = [];
    let repeatCount = 0;
    for (let i = 0; i < words.length; i++) {
      const prev = collapsed[collapsed.length - 1];
      if (prev && prev.toLowerCase() === words[i].toLowerCase()) {
        repeatCount += 1;
        if (repeatCount >= 2) continue;
      } else {
        repeatCount = 0;
      }
      collapsed.push(words[i]);
    }
    text = collapsed.join(' ').trim();
    if (!text) return '';
  }

  return text;
}

/**
 * Robust speech conditioning for 16kHz PSTN audio:
 * - Computes RMS & 99th-percentile magnitude (immune to single-sample line pops/clicks!)
 * - Rejects pure silence/hiss instead of amplifying static into hallucinated words
 * - Soft-limits spikes with tanh and pads 160ms silence on both ends for clean first/last phonemes
 */
function conditionFloat16kForAsr(samples) {
  const n = samples.length;
  if (n === 0) return null;

  // Fast strided sample magnitude estimate for 99th-percentile peak
  const stride = Math.max(1, Math.floor(n / 1024));
  const mags = [];
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    const v = samples[i];
    sumSq += v * v;
    if (i % stride === 0) {
      mags.push(Math.abs(v));
      count += 1;
    }
  }
  const rms = Math.sqrt(sumSq / n);
  mags.sort((a, b) => a - b);
  const p99 = count > 0 ? mags[Math.min(count - 1, Math.floor(count * 0.99))] : 0;

  // Ignore pure silence / line floor hiss so the model never hallucinates words out of static
  if (rms < 0.004 || p99 < 0.012) {
    return null;
  }

  // Smooth RMS-guided gain targeting clear conversational loudness while capping amplification at 6x
  const gainFromRms = 0.11 / Math.max(rms, 0.015);
  const gainFromPeak = 0.78 / Math.max(p99, 0.05);
  const gain = Math.max(0.6, Math.min(6.0, Math.min(gainFromRms, gainFromPeak)));

  // 160ms lead & trail silence cushion so Moonshine/Whisper never clip opening/closing consonants
  const padSamples = 2560;
  const out = new Float32Array(n + padSamples * 2);
  for (let i = 0; i < n; i++) {
    const scaled = samples[i] * gain;
    // Soft-limit line pops cleanly without crushing surrounding speech
    out[padSamples + i] = Math.abs(scaled) > 0.85 ? Math.tanh(scaled) : scaled;
  }
  return out;
}

let pipelinePromise = null;
let loadedEngineName = 'local-moonshine';
let loadFailedAt = 0;

async function getAsrPipeline() {
  if (!pipelinePromise && loadFailedAt && Date.now() - loadFailedAt < 60_000) {
    return null;
  }
  if (!pipelinePromise) {
    pipelinePromise = (async () => {
      const t0 = Date.now();
      const { pipeline, env } = await import('@huggingface/transformers');
      env.cacheDir =
        (workerData && workerData.cacheDir) ||
        (process.env.STT_CACHE_DIR || '').trim() ||
        '/tmp/voicedrop-stt-cache';
      env.allowLocalModels = true;
      if (env.backends?.onnx?.wasm) {
        env.backends.onnx.wasm.numThreads = Number(optimalThreads);
      }

      const requestedModel =
        (workerData && workerData.modelId) ||
        (process.env.VOICEDROP_STT_MODEL || '').trim() ||
        PRIMARY_MODEL;

      const candidates =
        requestedModel === FALLBACK_MODEL
          ? [FALLBACK_MODEL]
          : [requestedModel, FALLBACK_MODEL];

      let lastErr = null;
      for (const modelId of candidates) {
        try {
          console.log(
            `[VoiceDrop STT Worker] Loading zero-key local ASR (${modelId}, threads=${optimalThreads})...`
          );
          const transcriber = await pipeline('automatic-speech-recognition', modelId, {
            dtype: 'q8',
          });
          loadedEngineName = modelId.toLowerCase().includes('moonshine')
            ? 'local-moonshine'
            : 'local-whisper';

          try {
            await transcriber(new Float32Array(4800));
          } catch {
            // Ignore warmup noise
          }

          console.log(
            `[VoiceDrop STT Worker] Ready (${loadedEngineName}: ${modelId}) in ${Date.now() - t0}ms (cache=${env.cacheDir})`
          );
          return transcriber;
        } catch (err) {
          lastErr = err;
          console.warn(
            `[VoiceDrop STT Worker] Could not load ${modelId}, trying fallback:`,
            err?.message || err
          );
        }
      }
      throw lastErr || new Error('No local ASR model could be loaded');
    })().catch((err) => {
      console.error('[VoiceDrop STT Worker] Failed to initialize local ASR:', err?.message || err);
      pipelinePromise = null;
      loadFailedAt = Date.now();
      return null;
    });
  }
  return pipelinePromise;
}

if (parentPort) {
  parentPort.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const { id, type } = msg;

    if (type === 'warm') {
      try {
        const pipe = await getAsrPipeline();
        parentPort.postMessage({ id, ok: Boolean(pipe), engine: loadedEngineName });
      } catch (err) {
        parentPort.postMessage({ id, ok: false, error: err?.message || String(err) });
      }
      return;
    }

    if (type === 'transcribe') {
      try {
        const samples =
          msg.samples instanceof Float32Array
            ? msg.samples
            : new Float32Array(msg.samples.buffer || msg.samples);
        if (!samples || samples.length < 3200) {
          parentPort.postMessage({ id, ok: true, text: '' });
          return;
        }
        const conditioned = conditionFloat16kForAsr(samples);
        if (!conditioned) {
          parentPort.postMessage({ id, ok: true, text: '' });
          return;
        }
        const transcriber = await getAsrPipeline();
        if (!transcriber) {
          parentPort.postMessage({ id, ok: false, text: '' });
          return;
        }

        // Bound max_new_tokens proportionally to clip duration so noisy audio can NEVER hang in a loop!
        const durationSec = samples.length / 16000;
        const maxNewTokens = Math.min(128, Math.max(20, Math.ceil(durationSec * 12) + 8));
        const inferOpts =
          loadedEngineName === 'local-moonshine'
            ? { generate_kwargs: { max_new_tokens: maxNewTokens } }
            : {
                return_timestamps: false,
                num_beams: 1,
                do_sample: false,
                condition_on_previous_text: false,
                generate_kwargs: { max_new_tokens: maxNewTokens },
              };
        let result;
        try {
          result = await transcriber(conditioned, inferOpts);
        } catch {
          // Graceful fallback if the installed transformers.js build doesn't support nested generate_kwargs
          result = await transcriber(
            conditioned,
            loadedEngineName === 'local-moonshine'
              ? {}
              : { return_timestamps: false, num_beams: 1, do_sample: false }
          );
        }

        const rawText =
          typeof result === 'string'
            ? result
            : Array.isArray(result)
            ? result.map((r) => r?.text || '').join(' ')
            : String(result?.text || '');
        const cleaned = cleanTranscriptText(rawText);
        parentPort.postMessage({
          id,
          ok: true,
          text: cleaned,
          engine: loadedEngineName,
          confidence: msg.isFinal === false ? 0.87 : 0.94,
        });
      } catch (err) {
        console.error('[VoiceDrop STT Worker] Inference error:', err?.message || err);
        parentPort.postMessage({ id, ok: false, text: '', error: err?.message || String(err) });
      }
    }
  });
}
