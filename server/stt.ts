import { Worker } from 'node:worker_threads';
import type { TelephonyCodec, TelephonyRate } from './tts.ts';

// Precomputed exact ITU-T G.711 u-law -> Float32 lookup table (-1.0 .. +1.0)
const MULAW_TO_FLOAT32 = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const u = (~i) & 0xff;
  const sign = u & 0x80;
  const exp = (u >> 4) & 0x07;
  const mant = u & 0x0f;
  let sample = ((mant << 3) + 0x84) << exp;
  sample -= 0x84;
  MULAW_TO_FLOAT32[i] = (sign ? -sample : sample) / 32768;
}

/**
 * Decodes raw telephony bytes (`pcmu` @ 8kHz or `pcm16` @ 8k/16k/24kHz) into mono Float32.
 */
function decodeRawToFloat(frame: Buffer, codec: TelephonyCodec): Float32Array {
  if (!frame || frame.length === 0) return new Float32Array(0);
  if (codec === 'pcmu') {
    const out = new Float32Array(frame.length);
    for (let i = 0; i < frame.length; i++) {
      out[i] = MULAW_TO_FLOAT32[frame[i]];
    }
    return out;
  }
  const count = Math.floor(frame.length / 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = frame.readInt16LE(i * 2) / 32768;
  }
  return out;
}

/**
 * Stateful, click-free telephony decoder & resampler -> 16 kHz mono Float32.
 * Carries boundary history across every 20ms frame, removes DC offset, uses Catmull-Rom cubic
 * interpolation for 8kHz->16kHz upsampling, and applies a gentle anti-imaging low-pass filter
 * so consonants stay sharp and packet boundaries never click or distort.
 */
export class StreamingPcm16kResampler {
  private readonly codec: TelephonyCodec;
  private readonly srcRate: TelephonyRate;

  // 1-pole DC blocker state
  private dcPrevIn = 0;
  private dcPrevOut = 0;

  // Previous boundary samples for seamless cubic interpolation across 20ms packets
  private prev0 = 0; // n - 3
  private prev1 = 0; // n - 2
  private prev2 = 0; // n - 1
  private initialized = false;

  // Fractional phase accumulator for non-integer ratios (e.g., 24k -> 16k)
  private fracPos = 0;

  // Proper 2-stage anti-imaging low-pass (~3600 Hz @ 16kHz) to eliminate 8kHz upsampling hiss/crackle
  // (omega = 2*pi*3600/16000 = 1.4137 -> alpha = omega / (1 + omega) = 0.5857)
  private lpState1 = 0;
  private lpState2 = 0;
  private readonly lpAlpha = 0.5857;

  constructor(codec: TelephonyCodec, sampleRate: TelephonyRate) {
    this.codec = codec;
    this.srcRate = codec === 'pcmu' ? 8000 : sampleRate || 8000;
  }

  public push(frame: Buffer): Float32Array {
    const raw = decodeRawToFloat(frame, this.codec);
    if (raw.length === 0) return raw;

    // 1. Continuous DC-offset removal (eliminates PSTN line bias & low rumble)
    for (let i = 0; i < raw.length; i++) {
      const x = raw[i];
      const y = x - this.dcPrevIn + 0.995 * this.dcPrevOut;
      this.dcPrevIn = x;
      this.dcPrevOut = y;
      raw[i] = y;
    }

    if (this.srcRate === 16000) {
      return raw;
    }

    if (this.srcRate === 8000) {
      // Pad with 3 carried samples from the previous 20ms frame for seamless cubic interpolation
      if (!this.initialized) {
        this.prev0 = raw[0];
        this.prev1 = raw[0];
        this.prev2 = raw[0];
        this.initialized = true;
      }

      const n = raw.length;
      const ext = new Float32Array(n + 3);
      ext[0] = this.prev0;
      ext[1] = this.prev1;
      ext[2] = this.prev2;
      ext.set(raw, 3);

      // Update carry history for the next packet
      this.prev0 = ext[n];
      this.prev1 = ext[n + 1];
      this.prev2 = ext[n + 2];

      // Produce 2 samples per input sample using Catmull-Rom midpoint interpolation
      const out = new Float32Array(n * 2);
      for (let i = 0; i < n; i++) {
        // Current sample is ext[i + 1]; midpoint is between ext[i + 1] and ext[i + 2]
        const p0 = ext[i];
        const p1 = ext[i + 1];
        const p2 = ext[i + 2];
        const p3 = ext[i + 3];
        const mid = 0.5625 * (p1 + p2) - 0.0625 * (p0 + p3);

        // Two-stage anti-imaging low-pass (~3.6kHz) eliminates harsh stair-step/zipper hiss
        this.lpState1 += this.lpAlpha * (p1 - this.lpState1);
        this.lpState2 += this.lpAlpha * (this.lpState1 - this.lpState2);
        out[i * 2] = this.lpState2;
        this.lpState1 += this.lpAlpha * (mid - this.lpState1);
        this.lpState2 += this.lpAlpha * (this.lpState1 - this.lpState2);
        out[i * 2 + 1] = this.lpState2;
      }
      return out;
    }

    // General ratio (e.g., 24kHz -> 16kHz) with seamless carry-over
    if (!this.initialized) {
      this.prev2 = raw[0];
      this.initialized = true;
    }
    const ext = new Float32Array(raw.length + 1);
    ext[0] = this.prev2;
    ext.set(raw, 1);
    this.prev2 = raw[raw.length - 1];

    const step = this.srcRate / 16000;
    const outArr: number[] = [];
    let pos = this.fracPos;
    while (pos < raw.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = ext[idx];
      const s1 = ext[Math.min(idx + 1, ext.length - 1)];
      outArr.push(s0 + (s1 - s0) * frac);
      pos += step;
    }
    this.fracPos = pos - raw.length;
    return outArr.length > 0 ? Float32Array.from(outArr) : new Float32Array(0);
  }
}

/**
 * Stateless helper for one-shot frame decoding (uses cubic upsampling inside the frame).
 */
export function decodeFrameToFloat16k(
  frame: Buffer,
  codec: TelephonyCodec,
  sampleRate: TelephonyRate
): Float32Array {
  return new StreamingPcm16kResampler(codec, sampleRate).push(frame);
}

// --- Isolated Worker Thread Client (zero main-thread blocking!) ---

interface PendingRequest {
  resolve: (value: any) => void;
  timer: ReturnType<typeof setTimeout>;
}

let sttWorker: Worker | null = null;
let nextReqId = 1;
const pendingRequests = new Map<number, PendingRequest>();

function clearPendingRequests() {
  for (const [id, req] of pendingRequests.entries()) {
    clearTimeout(req.timer);
    req.resolve(null);
    pendingRequests.delete(id);
  }
}

function getOrStartSttWorker(): Worker | null {
  if (sttWorker) return sttWorker;
  try {
    const workerUrl = new URL('./sttWorker.mjs', import.meta.url);
    const worker = new Worker(workerUrl, {
      execArgv: [],
      workerData: {
        cacheDir: (process.env.STT_CACHE_DIR || '').trim() || '/tmp/voicedrop-stt-cache',
        modelId:
          (process.env.VOICEDROP_STT_MODEL || '').trim() ||
          'onnx-community/moonshine-tiny-ONNX',
      },
    });
    worker.unref();

    worker.on('message', (msg: any) => {
      if (!msg || typeof msg.id !== 'number') return;
      const req = pendingRequests.get(msg.id);
      if (!req) return;
      clearTimeout(req.timer);
      pendingRequests.delete(msg.id);
      req.resolve(msg);
    });

    worker.on('error', (err) => {
      console.error('[VoiceDrop STT] Worker thread error (non-fatal to live calls):', err?.message || err);
      if (sttWorker === worker) sttWorker = null;
      clearPendingRequests();
    });

    worker.on('exit', (code) => {
      if (code !== 0) {
        console.warn(`[VoiceDrop STT] Worker thread exited with code ${code}; will respawn on next call.`);
      }
      if (sttWorker === worker) sttWorker = null;
      clearPendingRequests();
    });

    sttWorker = worker;
    return worker;
  } catch (err: any) {
    console.error('[VoiceDrop STT] Could not spawn STT worker thread:', err?.message || err);
    return null;
  }
}

let warmInFlight: Promise<void> | null = null;

/**
 * Pre-warms VoiceDrop's built-in ultra-fast zero-key local ASR engine (Moonshine Tiny ONNX)
 * inside the background worker thread so the recipient's very first word decodes cleanly!
 */
export async function warmSttEngine(): Promise<void> {
  if (warmInFlight) return warmInFlight;
  warmInFlight = (async () => {
    const worker = getOrStartSttWorker();
    if (!worker) return;
    const id = nextReqId++;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(id);
        resolve();
      }, 90_000);
      pendingRequests.set(id, {
        resolve: () => resolve(),
        timer,
      });
      try {
        worker.postMessage({ id, type: 'warm' });
      } catch {
        clearTimeout(timer);
        pendingRequests.delete(id);
        resolve();
      }
    });
  })().finally(() => {
    warmInFlight = null;
  });
  return warmInFlight;
}

/**
 * Transcribes a 16kHz mono Float32 speech segment off the main thread using
 * VoiceDrop's built-in zero-key Moonshine Tiny ONNX worker (with automatic Whisper fallback).
 */
export async function transcribeTelephonySpeech(
  pcm16kFloat: Float32Array,
  isFinal = true
): Promise<{ text: string; engine: string; confidence: number } | null> {
  if (!pcm16kFloat || pcm16kFloat.length < 3200) return null; // < 200ms

  const worker = getOrStartSttWorker();
  if (!worker) return null;

  const id = nextReqId++;
  const transferable = new Float32Array(pcm16kFloat);

  const response = await new Promise<any>((resolve) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      resolve(null);
    }, 15_000);
    pendingRequests.set(id, { resolve, timer });
    try {
      worker.postMessage(
        { id, type: 'transcribe', samples: transferable, isFinal },
        [transferable.buffer]
      );
    } catch (err: any) {
      clearTimeout(timer);
      pendingRequests.delete(id);
      console.error('[VoiceDrop STT] Failed to post audio chunk to worker:', err?.message || err);
      resolve(null);
    }
  });

  if (response && response.ok && typeof response.text === 'string' && response.text.trim()) {
    return {
      text: response.text.trim(),
      engine: String(response.engine || 'local-moonshine'),
      confidence: typeof response.confidence === 'number' ? response.confidence : 0.92,
    };
  }
  return null;
}

export interface SpeechTranscriptMeta {
  utteranceId: string;
  isFinal: boolean;
}

export interface InboundSpeechTrackerOptions {
  callId: string;
  codec: TelephonyCodec;
  sampleRate: TelephonyRate;
  onSpeechActivity?: (speaking: boolean) => void;
  onTranscript: (
    text: string,
    confidence: number,
    engine: string,
    meta: SpeechTranscriptMeta
  ) => Promise<void> | void;
}

interface SpeechChunkEntry {
  samples: Float32Array;
  durationMs: number;
}

interface SttJob {
  utteranceId: string;
  isFinal: boolean;
  audio: Float32Array;
}

/**
 * Smooth, high-accuracy streaming Voice Activity Detector + non-thrashing Moonshine Tiny STT.
 * - Stateful click-free 16kHz resampling with DC removal & anti-imaging filter
 * - Dual-threshold Schmitt hysteresis VAD (never cuts off soft consonants mid-word!)
 * - 300ms pre-roll + 220ms trailing cushion + natural 680ms sentence pause detection
 * - Single-flight live partials (only schedules when worker is idle so CPU never hangs or lags!)
 */
export class InboundSpeechTracker {
  private readonly callId: string;
  private readonly codec: TelephonyCodec;
  private readonly sampleRate: TelephonyRate;
  private readonly resampler: StreamingPcm16kResampler;
  private readonly onSpeechActivity?: (speaking: boolean) => void;
  private readonly onTranscript: InboundSpeechTrackerOptions['onTranscript'];

  private readonly preRoll: SpeechChunkEntry[] = [];
  private preRollMs = 0;
  private readonly maxPreRollMs = 300;

  private speechChunks: SpeechChunkEntry[] = [];
  private isSpeaking = false;
  private utteranceSeq = 0;
  private currentUtteranceId = '';
  private onsetMs = 0;
  private voicedMsInUtterance = 0;
  private trailingSilenceMs = 0;
  private totalMsInUtterance = 0;
  private peakRmsInUtterance = 0;
  private lastPartialSentAtMs = 0;
  private noiseFloor = 0.006;
  private closed = false;
  private loggedFirstFrame = false;
  private framesSeen = 0;
  private maxRmsSeen = 0;

  private readonly finalQueue: SttJob[] = [];
  private latestPartialJob: SttJob | null = null;
  private processingQueue = false;
  private readonly lastEmittedTextByUtterance = new Map<string, string>();

  constructor(opts: InboundSpeechTrackerOptions) {
    this.callId = opts.callId;
    this.codec = opts.codec;
    this.sampleRate = opts.sampleRate;
    this.resampler = new StreamingPcm16kResampler(opts.codec, opts.sampleRate);
    this.onSpeechActivity = opts.onSpeechActivity;
    this.onTranscript = opts.onTranscript;
  }

  public pushFrame(rawFrame: Buffer): void {
    if (this.closed || !rawFrame || rawFrame.length === 0) return;

    const samples = this.resampler.push(rawFrame);
    if (samples.length === 0) return;

    const frameMs = (samples.length / 16000) * 1000;
    let sumSq = 0;
    for (let i = 0; i < samples.length; i++) {
      sumSq += samples[i] * samples[i];
    }
    const rms = Math.sqrt(sumSq / samples.length);

    this.framesSeen += 1;
    if (rms > this.maxRmsSeen) this.maxRmsSeen = rms;

    if (!this.loggedFirstFrame) {
      this.loggedFirstFrame = true;
      console.log(
        `[VoiceDrop STT] Smooth streaming STT active callId=${this.callId} codec=${this.codec} rate=${this.sampleRate}Hz bytes=${rawFrame.length} frameMs=${frameMs.toFixed(1)}`
      );
    }

    // Schmitt-trigger hysteresis: higher threshold to enter speech, lower threshold to stay in speech
    // so soft consonants ("s", "f", "t", "h") and natural dips never split a single word in half!
    const enterThreshold = Math.max(0.011, Math.min(0.05, this.noiseFloor * 2.6));
    const exitThreshold = Math.max(0.007, Math.min(0.035, this.noiseFloor * 1.65));

    if (!this.isSpeaking) {
      const isVoice = rms >= enterThreshold;
      this.preRoll.push({ samples, durationMs: frameMs });
      this.preRollMs += frameMs;
      while (this.preRollMs > this.maxPreRollMs && this.preRoll.length > 1) {
        const dropped = this.preRoll.shift()!;
        this.preRollMs -= dropped.durationMs;
      }

      if (isVoice) {
        this.onsetMs += frameMs;
        if (this.onsetMs >= 60) {
          this.utteranceSeq += 1;
          this.currentUtteranceId = `utt_${this.callId}_${this.utteranceSeq}`;
          this.isSpeaking = true;
          this.speechChunks = [...this.preRoll];
          this.totalMsInUtterance = this.preRollMs;
          this.voicedMsInUtterance = this.onsetMs;
          this.trailingSilenceMs = 0;
          this.peakRmsInUtterance = rms;
          this.lastPartialSentAtMs = 0;
          this.preRoll.length = 0;
          this.preRollMs = 0;
          this.onSpeechActivity?.(true);
        }
      } else {
        this.onsetMs = 0;
        // Track background noise smoothly without letting loud bursts yank the threshold up
        const clamped = Math.min(rms, 0.035);
        this.noiseFloor = this.noiseFloor * 0.96 + clamped * 0.04;
      }
      return;
    }

    // Inside an active spoken utterance
    const isVoice = rms >= exitThreshold;
    this.speechChunks.push({ samples, durationMs: frameMs });
    this.totalMsInUtterance += frameMs;
    if (rms > this.peakRmsInUtterance) {
      this.peakRmsInUtterance = rms;
    }

    if (isVoice) {
      this.voicedMsInUtterance += frameMs;
      this.trailingSilenceMs = 0;
    } else {
      this.trailingSilenceMs += frameMs;
    }

    // Non-thrashing live word updates: ONLY schedule a partial when the STT worker is completely idle
    // so live partials never pile up, freeze CPU, or delay clean final transcriptions!
    const msSinceLastPartial = this.totalMsInUtterance - this.lastPartialSentAtMs;
    const workerIdle = !this.processingQueue && this.finalQueue.length === 0;
    const readyForFirstPartial =
      this.lastPartialSentAtMs === 0 &&
      this.voicedMsInUtterance >= 260 &&
      this.totalMsInUtterance >= 620;
    const readyForNextPartial =
      this.lastPartialSentAtMs > 0 &&
      msSinceLastPartial >= 720 &&
      this.trailingSilenceMs < 240;

    if (
      workerIdle &&
      (readyForFirstPartial || readyForNextPartial) &&
      this.peakRmsInUtterance >= 0.014 &&
      this.totalMsInUtterance < 6500
    ) {
      this.lastPartialSentAtMs = this.totalMsInUtterance;
      this.schedulePartialSnapshot();
    }

    // Natural sentence endpointing:
    // - 680ms pause ends a normal sentence cleanly (preserves mid-sentence & digit pauses!)
    // - After 8.5s, split at the very next brief breath pause (>= 220ms)
    // - Hard ceiling 12s prevents unbounded segments on continuous background sound
    const naturalPauseEnd = this.trailingSilenceMs >= 680;
    const softMaxPauseEnd = this.totalMsInUtterance >= 8500 && this.trailingSilenceMs >= 220;
    const hardMaxEnd = this.totalMsInUtterance >= 12000;

    if (naturalPauseEnd || softMaxPauseEnd || hardMaxEnd) {
      this.flushCurrentUtterance();
    }
  }

  public flushAndClose(): void {
    if (this.closed) return;
    if (this.isSpeaking) {
      this.flushCurrentUtterance();
    } else {
      this.onSpeechActivity?.(false);
    }
    this.latestPartialJob = null;
    console.log(
      `[VoiceDrop STT] Closed tracker callId=${this.callId} frames=${this.framesSeen} peakRms=${this.maxRmsSeen.toFixed(4)}`
    );
    this.closed = true;
  }

  private mergeChunks(chunks: SpeechChunkEntry[]): Float32Array {
    let totalSamples = 0;
    for (const c of chunks) totalSamples += c.samples.length;
    const merged = new Float32Array(totalSamples);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c.samples, offset);
      offset += c.samples.length;
    }
    return merged;
  }

  private schedulePartialSnapshot(): void {
    if (!this.currentUtteranceId || this.speechChunks.length === 0) return;
    const merged = this.mergeChunks(this.speechChunks);
    if (merged.length < 4800) return; // >= 300ms

    this.latestPartialJob = {
      utteranceId: this.currentUtteranceId,
      isFinal: false,
      audio: merged,
    };
    void this.drainQueue();
  }

  private flushCurrentUtterance(): void {
    const utteranceId = this.currentUtteranceId;
    const rawChunks = this.speechChunks;
    const voicedMs = this.voicedMsInUtterance;
    const peakRms = this.peakRmsInUtterance;
    const trailingSilenceMs = this.trailingSilenceMs;

    this.speechChunks = [];
    this.isSpeaking = false;
    this.currentUtteranceId = '';
    this.onsetMs = 0;
    this.voicedMsInUtterance = 0;
    this.trailingSilenceMs = 0;
    this.totalMsInUtterance = 0;
    this.peakRmsInUtterance = 0;
    this.lastPartialSentAtMs = 0;
    this.onSpeechActivity?.(false);

    if (this.latestPartialJob?.utteranceId === utteranceId) {
      this.latestPartialJob = null;
    }

    // Preserve a generous 220ms trailing cushion so final consonants are never clipped
    let trimBudgetMs = Math.max(0, trailingSilenceMs - 220);
    let endIdx = rawChunks.length;
    while (endIdx > 1 && trimBudgetMs >= rawChunks[endIdx - 1].durationMs) {
      trimBudgetMs -= rawChunks[endIdx - 1].durationMs;
      endIdx -= 1;
    }
    const chunks = rawChunks.slice(0, endIdx);

    let totalMs = 0;
    for (const c of chunks) totalMs += c.durationMs;

    if (voicedMs < 160 || peakRms < 0.014 || totalMs < 260) {
      return;
    }

    const merged = this.mergeChunks(chunks);
    if (merged.length < 3200) return;

    // Generous queue cap so spoken sentences are never silently dropped during short CPU spikes
    if (this.finalQueue.length >= 16) {
      this.finalQueue.shift();
    }
    this.finalQueue.push({
      utteranceId,
      isFinal: true,
      audio: merged,
    });
    void this.drainQueue();
  }

  private async drainQueue(): Promise<void> {
    if (this.processingQueue) return;
    this.processingQueue = true;

    try {
      while (this.finalQueue.length > 0 || this.latestPartialJob !== null) {
        let job: SttJob;
        if (this.finalQueue.length > 0) {
          job = this.finalQueue.shift()!;
        } else {
          job = this.latestPartialJob!;
          this.latestPartialJob = null;
        }

        const t0 = Date.now();
        const result = await transcribeTelephonySpeech(job.audio, job.isFinal);
        if (result && result.text) {
          const prevText = this.lastEmittedTextByUtterance.get(job.utteranceId);
          if (!job.isFinal && prevText === result.text) {
            continue;
          }
          if (!job.isFinal && this.currentUtteranceId !== job.utteranceId) {
            continue;
          }
          this.lastEmittedTextByUtterance.set(job.utteranceId, result.text);
          if (job.isFinal && this.lastEmittedTextByUtterance.size > 60) {
            const oldest = this.lastEmittedTextByUtterance.keys().next().value;
            if (oldest) this.lastEmittedTextByUtterance.delete(oldest);
          }
          console.log(
            `[VoiceDrop STT] callId=${this.callId} ${job.isFinal ? 'FINAL' : 'LIVE'} engine=${result.engine} ms=${Date.now() - t0} text="${result.text}"`
          );
          await this.onTranscript(result.text, result.confidence, result.engine, {
            utteranceId: job.utteranceId,
            isFinal: job.isFinal,
          });
        }
      }
    } catch (err) {
      console.error(`[VoiceDrop STT] Queue error for callId=${this.callId}:`, err);
    } finally {
      this.processingQueue = false;
    }
  }
}
