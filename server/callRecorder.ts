import { StreamingPcm16kResampler } from './stt.ts';
import type { TelephonyCodec, TelephonyRate } from './tts.ts';

interface TimedAudioSegment {
  offsetMs: number;
  samples: Float32Array;
}

const RECORDER_SAMPLE_RATE = 16000;
const MAX_RECORDING_MS = 15 * 60 * 1000; // 15 min cap to bound RAM cleanly
const STITCH_TOLERANCE_SAMPLES = Math.round(0.14 * RECORDER_SAMPLE_RATE); // 140ms smooth jitter tolerance
const FADE_SAMPLES = Math.round(0.004 * RECORDER_SAMPLE_RATE); // 4ms anti-click edge fade on genuine gaps

/**
 * Computes a pop-resistant speech level (99th percentile magnitude) so a single PSTN click
 * never forces the entire recipient recording to stay quiet.
 */
function computeRobustLevel(track: Float32Array): { p99: number; rms: number } {
  const n = track.length;
  if (n === 0) return { p99: 0, rms: 0 };
  const stride = Math.max(1, Math.floor(n / 4096));
  const mags: number[] = [];
  let activeSumSq = 0;
  let activeCount = 0;
  for (let i = 0; i < n; i += stride) {
    const a = Math.abs(track[i]);
    mags.push(a);
    if (a > 0.008) {
      activeSumSq += a * a;
      activeCount += 1;
    }
  }
  mags.sort((a, b) => a - b);
  const p99 = mags.length > 0 ? mags[Math.min(mags.length - 1, Math.floor(mags.length * 0.99))] : 0;
  const rms = activeCount > 0 ? Math.sqrt(activeSumSq / activeCount) : 0;
  return { p99, rms };
}

/**
 * Smoothly writes timed segments into a continuous Float32 track:
 * - Zero clicks/breaks from network jitter (back-to-back stitching within 140ms)
 * - Never overwrites already-written samples backwards
 * - Applies a subtle 4ms fade-out/fade-in across genuine >140ms silence gaps
 */
function renderSegmentsSmoothly(segments: TimedAudioSegment[], totalSamples: number): Float32Array {
  const track = new Float32Array(totalSamples);
  let cursor = 0;
  let hasWritten = false;

  for (const seg of segments) {
    const targetStart = Math.round((seg.offsetMs / 1000) * RECORDER_SAMPLE_RATE);
    const isClose = hasWritten && Math.abs(targetStart - cursor) <= STITCH_TOLERANCE_SAMPLES;
    // Never overwrite backwards! Keep continuous when jitter is within 140ms.
    const start = isClose ? cursor : Math.max(cursor, targetStart);
    const isGap = hasWritten && !isClose && start > cursor;

    if (isGap) {
      // Gentle 4ms fade-out on the tail of the previous audio chunk before a real silence gap
      const fadeOutLen = Math.min(FADE_SAMPLES, cursor);
      for (let i = 0; i < fadeOutLen; i++) {
        track[cursor - 1 - i] *= i / fadeOutLen;
      }
    }

    const len = Math.min(seg.samples.length, totalSamples - start);
    if (len > 0) {
      track.set(seg.samples.subarray(0, len), start);
      if (isGap) {
        // Gentle 4ms fade-in on the new chunk after a real silence gap
        const fadeInLen = Math.min(FADE_SAMPLES, len);
        for (let i = 0; i < fadeInLen; i++) {
          track[start + i] *= i / fadeInLen;
        }
      }
      cursor = start + len;
      hasWritten = true;
    }
  }

  return track;
}

/**
 * Real-time dual-leg telephony audio recorder (captures BOTH outbound prompts
 * AND recipient inbound voice with stateful click-free resampling & smooth jitter stitching).
 * Mixes into a crisp, soft-limited 16kHz 16-bit PCM WAV buffer with zero external dependencies.
 */
export class LiveCallRecorder {
  private readonly callId: string;
  private readonly startedAtMs: number;
  private inboundResampler: StreamingPcm16kResampler | null = null;
  private outboundResampler: StreamingPcm16kResampler | null = null;
  private lastInboundOffsetMs = 0;
  private lastOutboundOffsetMs = 0;
  private inboundCursorSamples = 0;
  private outboundCursorSamples = 0;
  private readonly inboundSegments: TimedAudioSegment[] = [];
  private readonly outboundSegments: TimedAudioSegment[] = [];
  private inboundBytes = 0;
  private outboundBytes = 0;
  private maxEndSample = 0;
  private finalized = false;

  constructor(callId: string) {
    this.callId = callId;
    this.startedAtMs = Date.now();
  }

  public recordInbound(frame: Buffer, codec: TelephonyCodec, sampleRate: TelephonyRate): void {
    if (this.finalized || !frame || frame.length === 0) return;
    const rawOffset = Date.now() - this.startedAtMs;
    if (rawOffset > MAX_RECORDING_MS) return;
    const offsetMs = Math.max(this.lastInboundOffsetMs, rawOffset);
    this.lastInboundOffsetMs = offsetMs;

    if (!this.inboundResampler) {
      this.inboundResampler = new StreamingPcm16kResampler(codec, sampleRate);
    }
    const samples = this.inboundResampler.push(frame);
    if (samples.length === 0) return;

    this.inboundBytes += frame.length;
    this.inboundSegments.push({ offsetMs, samples });
    const targetStart = Math.round((offsetMs / 1000) * RECORDER_SAMPLE_RATE);
    const start =
      this.inboundCursorSamples > 0 &&
      Math.abs(targetStart - this.inboundCursorSamples) <= STITCH_TOLERANCE_SAMPLES
        ? this.inboundCursorSamples
        : Math.max(this.inboundCursorSamples, targetStart);
    this.inboundCursorSamples = start + samples.length;
    if (this.inboundCursorSamples > this.maxEndSample) {
      this.maxEndSample = this.inboundCursorSamples;
    }
  }

  public recordOutbound(frame: Buffer, codec: TelephonyCodec, sampleRate: TelephonyRate): void {
    if (this.finalized || !frame || frame.length === 0) return;
    const rawOffset = Date.now() - this.startedAtMs;
    if (rawOffset > MAX_RECORDING_MS) return;
    const offsetMs = Math.max(this.lastOutboundOffsetMs, rawOffset);
    this.lastOutboundOffsetMs = offsetMs;

    if (!this.outboundResampler) {
      this.outboundResampler = new StreamingPcm16kResampler(codec, sampleRate);
    }
    const samples = this.outboundResampler.push(frame);
    if (samples.length === 0) return;

    this.outboundBytes += frame.length;
    this.outboundSegments.push({ offsetMs, samples });
    const targetStart = Math.round((offsetMs / 1000) * RECORDER_SAMPLE_RATE);
    const start =
      this.outboundCursorSamples > 0 &&
      Math.abs(targetStart - this.outboundCursorSamples) <= STITCH_TOLERANCE_SAMPLES
        ? this.outboundCursorSamples
        : Math.max(this.outboundCursorSamples, targetStart);
    this.outboundCursorSamples = start + samples.length;
    if (this.outboundCursorSamples > this.maxEndSample) {
      this.maxEndSample = this.outboundCursorSamples;
    }
  }

  public finalize(): {
    wavBuffer: Buffer;
    durationSec: number;
    inboundBytes: number;
    outboundBytes: number;
  } | null {
    if (this.finalized) return null;
    this.finalized = true;

    const totalSamples = Math.min(
      this.maxEndSample + STITCH_TOLERANCE_SAMPLES,
      Math.round((MAX_RECORDING_MS / 1000) * RECORDER_SAMPLE_RATE)
    );

    // Need at least 250ms of recorded audio
    if (totalSamples < RECORDER_SAMPLE_RATE / 4) {
      this.inboundSegments.length = 0;
      this.outboundSegments.length = 0;
      return null;
    }

    const inboundTrack = renderSegmentsSmoothly(this.inboundSegments, totalSamples);
    const outboundTrack = renderSegmentsSmoothly(this.outboundSegments, totalSamples);

    // Free raw segment references immediately
    this.inboundSegments.length = 0;
    this.outboundSegments.length = 0;
    this.inboundResampler = null;
    this.outboundResampler = null;

    // Pop-resistant recipient leveling using 99th percentile + active RMS
    const inLevel = computeRobustLevel(inboundTrack);
    let inboundGain = 1.0;
    if (inLevel.p99 > 0.015 && inLevel.rms > 0.008) {
      const targetByP99 = 0.72 / Math.max(inLevel.p99, 0.05);
      const targetByRms = 0.14 / Math.max(inLevel.rms, 0.02);
      inboundGain = Math.max(0.8, Math.min(5.5, Math.min(targetByP99, targetByRms)));
    }
    const outboundGain = 0.82;

    // Encode standard 16kHz mono 16-bit PCM WAV with soft limiting
    const dataBytes = totalSamples * 2;
    const wav = Buffer.alloc(44 + dataBytes);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + dataBytes, 4);
    wav.write('WAVE', 8);
    wav.write('fmt ', 12);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); // PCM
    wav.writeUInt16LE(1, 22); // mono
    wav.writeUInt32LE(RECORDER_SAMPLE_RATE, 24);
    wav.writeUInt32LE(RECORDER_SAMPLE_RATE * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(dataBytes, 40);

    for (let i = 0; i < totalSamples; i++) {
      const mixed = inboundTrack[i] * inboundGain + outboundTrack[i] * outboundGain;
      // Smooth soft-clipper prevents harsh digital clipping when both sides speak simultaneously
      const limited = Math.abs(mixed) > 0.85 ? Math.tanh(mixed) : mixed;
      const clamped = Math.max(-1, Math.min(1, limited));
      wav.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
    }

    const durationSec = Math.max(1, Math.round(totalSamples / RECORDER_SAMPLE_RATE));
    console.log(
      `[VoiceDrop Recorder] Finalized callId=${this.callId} duration=${durationSec}s wavKB=${Math.round(wav.length / 1024)} inBytes=${this.inboundBytes} outBytes=${this.outboundBytes} inGain=${inboundGain.toFixed(2)}x`
    );

    return {
      wavBuffer: wav,
      durationSec,
      inboundBytes: this.inboundBytes,
      outboundBytes: this.outboundBytes,
    };
  }
}
