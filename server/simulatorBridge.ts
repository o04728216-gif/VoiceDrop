import { synthesizeTelephonyAudio } from './tts.ts';
import { getHoldMusicTrack, scaleHoldMusicFrame } from './holdMusic.ts';
import {
  broadcastMonitorAudio,
  closeMonitorSubscribers,
} from './audioMonitor.ts';

const SIM_SAMPLE_RATE = 16000;
const SIM_FRAME_MS = 20;
const SIM_FRAME_SAMPLES = (SIM_SAMPLE_RATE * SIM_FRAME_MS) / 1000; // 320 samples
const SIM_FRAME_BYTES = SIM_FRAME_SAMPLES * 2; // 640 bytes PCM16 mono

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SimulatedCallState {
  callId: string;
  voice?: string;
  playbackEpoch: number;
  ended: boolean;
  liveMicActive: boolean;
  holdMusicActive: boolean;
  holdMusicEpoch?: number;
}

const activeSimCalls = new Map<string, SimulatedCallState>();

export function ensureSimulatedCallState(callId: string, voice?: string): SimulatedCallState {
  let state = activeSimCalls.get(callId);
  if (!state) {
    state = {
      callId,
      voice,
      playbackEpoch: 0,
      ended: false,
      liveMicActive: false,
      holdMusicActive: false,
    };
    activeSimCalls.set(callId, state);
  } else if (voice) {
    state.voice = voice;
  }
  return state;
}

export function getSimulatedCallState(callId: string): SimulatedCallState | undefined {
  return activeSimCalls.get(callId);
}

export function isSimulatedCallMicActive(callId: string): boolean {
  return Boolean(activeSimCalls.get(callId)?.liveMicActive);
}

export function stopSimulatedPlayback(callId: string): void {
  const state = activeSimCalls.get(callId);
  if (!state) return;
  state.playbackEpoch += 1;
  state.holdMusicActive = false;
}

export function stopSimulatedHoldMusic(callId: string): boolean {
  const state = activeSimCalls.get(callId);
  if (!state || !state.holdMusicActive) return false;
  state.holdMusicActive = false;
  state.playbackEpoch += 1;
  return true;
}

export function setSimulatedLiveMicActive(callId: string, active: boolean): boolean {
  const state = activeSimCalls.get(callId);
  if (!state || state.ended) return false;
  state.liveMicActive = active;
  if (active) {
    stopSimulatedPlayback(callId);
  }
  return true;
}

/**
 * Streams real Edge Neural TTS synthesized audio frames over the exact same /api/call/audio-monitor
 * WebSocket pipeline used by live calls (zero overlap, instant priority preemption).
 */
export async function sayOnSimulatedCall(
  callId: string,
  text: string,
  options?: { preempt?: boolean; voice?: string }
): Promise<boolean> {
  const cleanText = String(text || '').trim();
  const state = activeSimCalls.get(callId);
  if (!state || state.ended || !cleanText || state.liveMicActive) return false;

  const preempt = options?.preempt ?? true;
  if (preempt) {
    state.playbackEpoch += 1;
    state.holdMusicActive = false;
  }
  const myEpoch = state.playbackEpoch;

  try {
    const synthesized = await synthesizeTelephonyAudio(cleanText, {
      voice: options?.voice || state.voice,
      codec: 'pcm16',
      sampleRate: SIM_SAMPLE_RATE,
    });

    if (state.ended || state.playbackEpoch !== myEpoch || state.liveMicActive) {
      return false;
    }

    const audioBuf = synthesized.audio;
    const totalFrames = Math.ceil(audioBuf.length / SIM_FRAME_BYTES);
    let nextFrameAt = Date.now();

    for (let i = 0; i < totalFrames; i++) {
      if (state.ended || state.playbackEpoch !== myEpoch || state.liveMicActive) {
        return false;
      }
      const start = i * SIM_FRAME_BYTES;
      const end = Math.min(start + SIM_FRAME_BYTES, audioBuf.length);
      let frame = audioBuf.subarray(start, end);
      if (frame.length < SIM_FRAME_BYTES) {
        const padded = Buffer.alloc(SIM_FRAME_BYTES, 0);
        frame.copy(padded);
        frame = padded;
      }

      broadcastMonitorAudio(callId, frame, 1.0);

      nextFrameAt += SIM_FRAME_MS;
      const waitMs = nextFrameAt - Date.now();
      if (waitMs > 1) {
        await sleepMs(waitMs);
      } else if (waitMs < -60) {
        nextFrameAt = Date.now();
      }
    }

    return !state.ended && state.playbackEpoch === myEpoch;
  } catch (err) {
    console.warn(`[Simulator Audio] TTS stream error for ${callId}:`, err);
    return false;
  }
}

/**
 * Streams the exact same built-in soft ambient smooth-jazz loop over /api/call/audio-monitor
 * with smooth 1.2s sine fade-in and instant preemption on any prompt, Talk Live, voicemail, or hangup.
 */
export async function startSimulatedHoldMusic(
  callId: string,
  options?: {
    breathPauseMs?: number;
    onStateChange?: (active: boolean) => void;
  }
): Promise<boolean> {
  const state = activeSimCalls.get(callId);
  if (!state || state.ended || state.liveMicActive || state.holdMusicActive) {
    return false;
  }

  const entryEpoch = state.playbackEpoch;
  const breathPauseMs = options?.breathPauseMs ?? 320;
  if (breathPauseMs > 0) {
    await sleepMs(breathPauseMs);
  }

  if (
    state.ended ||
    state.playbackEpoch !== entryEpoch ||
    state.liveMicActive ||
    state.holdMusicActive ||
    !activeSimCalls.has(callId)
  ) {
    return false;
  }

  const myEpoch = (state.playbackEpoch += 1);
  state.holdMusicActive = true;
  state.holdMusicEpoch = myEpoch;
  options?.onStateChange?.(true);

  const track = getHoldMusicTrack('pcm16', SIM_SAMPLE_RATE);
  let frameIdx = 0;
  let sentCount = 0;
  let nextFrameAt = Date.now();

  try {
    while (
      !state.ended &&
      state.playbackEpoch === myEpoch &&
      state.holdMusicActive &&
      !state.liveMicActive &&
      activeSimCalls.has(callId)
    ) {
      const start = frameIdx * track.frameBytes;
      const rawFrame = track.audio.subarray(start, start + track.frameBytes);
      const fadeProgress = sentCount < track.fadeInFrames ? sentCount / track.fadeInFrames : 1;
      const gain = fadeProgress < 1 ? Math.sin(fadeProgress * (Math.PI / 2)) : 1;
      const frame = gain < 0.995 ? scaleHoldMusicFrame(rawFrame, 'pcm16', gain) : rawFrame;

      broadcastMonitorAudio(callId, frame, 1.0);

      frameIdx = (frameIdx + 1) % track.totalFrames;
      sentCount += 1;
      nextFrameAt += SIM_FRAME_MS;

      const waitMs = nextFrameAt - Date.now();
      if (waitMs > 1) {
        await sleepMs(waitMs);
      } else if (waitMs < -60) {
        nextFrameAt = Date.now();
      }
    }
    return true;
  } finally {
    if (state.holdMusicEpoch === myEpoch) {
      state.holdMusicActive = false;
      state.holdMusicEpoch = undefined;
      options?.onStateChange?.(false);
    }
  }
}

export function endSimulatedCall(callId: string): void {
  const state = activeSimCalls.get(callId);
  if (state) {
    state.ended = true;
    state.liveMicActive = false;
    state.holdMusicActive = false;
    state.holdMusicEpoch = undefined;
    state.playbackEpoch += 1;
    activeSimCalls.delete(callId);
  }
  closeMonitorSubscribers(callId);
}
