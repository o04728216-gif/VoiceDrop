import { getDeviceId } from './deviceSession';

const DEFAULT_SAMPLE_RATE = 16000;
const MIC_FRAME_SAMPLES_16K = 320; // 20ms @ 16kHz mono PCM16 (640 bytes)

export interface LiveAudioMonitorCallbacks {
  onStatusChange?: (state: {
    connected: boolean;
    listening: boolean;
    micActive: boolean;
    error?: string | null;
  }) => void;
  onMicLevel?: (level: number) => void;
  onEnded?: () => void;
}

/**
 * Full-duplex browser Web Audio bridge for real-time 2-way calls over /api/call/audio-monitor:
 *   - Listen Live: plays 16kHz mono PCM16 recipient voice with smooth jitter buffering
 *   - Send My Mic: captures browser microphone (with echo cancellation & noise suppression),
 *     downsamples cleanly to 16kHz PCM16 20ms frames, and streams live into the call
 */
export class LiveAudioMonitor {
  private ws: WebSocket | null = null;
  private playCtx: AudioContext | null = null;
  private micCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micProcessor: ScriptProcessorNode | null = null;
  private micMuteGain: GainNode | null = null;
  private nextPlayTime = 0;
  private sampleRate = DEFAULT_SAMPLE_RATE;
  private callId = '';
  private stopped = false;
  private connected = false;
  private listening = false;
  private micActive = false;
  private micOpening = false;
  private wantMicAfterOpen = false;
  private micResamplePos = 0;
  private micPrevSample = 0;
  private micLpState = 0;
  private micLastLevelEmitAt = 0;
  private micPending16k: number[] = [];
  private lastPlaySample = 0;
  private playPrevSample = 0;
  private playFracPos = 0;
  private callbacks: LiveAudioMonitorCallbacks;

  constructor(callbacks: LiveAudioMonitorCallbacks = {}) {
    this.callbacks = callbacks;
  }

  private emitStatus(error: string | null = null) {
    this.callbacks.onStatusChange?.({
      connected: this.connected,
      listening: this.listening,
      micActive: this.micActive,
      error,
    });
  }

  private ensurePlayContext(): AudioContext | null {
    if (this.playCtx) {
      if (this.playCtx.state === 'suspended') {
        void this.playCtx.resume().catch(() => {});
      }
      return this.playCtx;
    }
    try {
      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.playCtx = new AudioCtxCtor();
      if (this.playCtx.state === 'suspended') {
        void this.playCtx.resume().catch(() => {});
      }
      this.nextPlayTime = this.playCtx.currentTime + 0.11;
      return this.playCtx;
    } catch {
      return null;
    }
  }

  public start(callId: string, options?: { listen?: boolean }): void {
    if (!callId || typeof window === 'undefined') return;
    if (this.ws && this.callId === callId && !this.stopped) {
      if (options?.listen !== undefined) {
        this.listening = options.listen;
        if (this.listening) this.ensurePlayContext();
        this.emitStatus();
      }
      return;
    }

    this.stop();
    this.stopped = false;
    this.callId = callId;
    this.listening = options?.listen ?? false;

    const deviceId = getDeviceId();
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/api/call/audio-monitor?callId=${encodeURIComponent(
      callId
    )}&deviceId=${encodeURIComponent(deviceId)}`;

    try {
      if (this.listening) {
        this.ensurePlayContext();
      }

      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.onopen = () => {
        if (this.stopped || this.ws !== ws) return;
        this.connected = true;
        this.emitStatus();
        if (this.wantMicAfterOpen) {
          this.wantMicAfterOpen = false;
          void this.enableMic();
        }
      };

      ws.onmessage = (event) => {
        if (this.stopped) return;
        if (typeof event.data === 'string') {
          try {
            const msg = JSON.parse(event.data);
            if (msg?.type === 'audio.format' && Number(msg.sampleRate) > 0) {
              this.sampleRate = Number(msg.sampleRate);
            } else if (msg?.type === 'mic.ack') {
              const active = msg.active === true;
              if (!active && this.micActive) {
                this.teardownMicNodes();
                this.micActive = false;
                this.callbacks.onMicLevel?.(0);
              } else {
                this.micActive = active;
              }
              this.emitStatus(
                msg.reason === 'taken_over' ? 'Microphone taken over in another tab.' : null
              );
            } else if (msg?.type === 'audio.end') {
              this.stop();
              this.callbacks.onEnded?.();
            }
          } catch {
            // Ignore malformed control packet
          }
          return;
        }

        if (this.listening && event.data instanceof ArrayBuffer) {
          this.playPcm16Buffer(event.data);
        }
      };

      ws.onclose = () => {
        if (this.ws === ws) {
          this.stop();
          this.callbacks.onEnded?.();
        }
      };

      ws.onerror = () => {
        if (!this.stopped) {
          this.emitStatus('Live audio stream connection interrupted.');
        }
      };
    } catch {
      this.stop();
      this.emitStatus('Could not open live audio connection.');
    }
  }

  public setListening(enabled: boolean): void {
    this.listening = enabled;
    if (enabled) {
      this.ensurePlayContext();
      if (this.playCtx) {
        this.nextPlayTime = this.playCtx.currentTime + 0.11;
      }
    }
    this.emitStatus();
  }

  public async enableMic(): Promise<boolean> {
    if (this.stopped || !this.callId) return false;
    if (this.micActive || this.micOpening) return true;
    if (!navigator.mediaDevices?.getUserMedia) {
      this.emitStatus('Microphone access is not available in this browser (requires HTTPS).');
      return false;
    }

    if (!this.ws || this.ws.readyState === WebSocket.CONNECTING) {
      this.wantMicAfterOpen = true;
      if (!this.ws) {
        this.start(this.callId, { listen: this.listening });
      }
      return true;
    }

    if (this.ws.readyState !== WebSocket.OPEN) {
      this.emitStatus('Live audio connection is not open yet.');
      return false;
    }

    this.micOpening = true;
    try {
      this.teardownMicNodes();

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
        video: false,
      });

      if (this.stopped || !this.micOpening || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        stream.getTracks().forEach((t) => t.stop());
        return false;
      }

      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const micCtx = new AudioCtxCtor();
      if (micCtx.state === 'suspended') {
        await micCtx.resume().catch(() => {});
      }

      const source = micCtx.createMediaStreamSource(stream);
      // 2048 samples (~42.6ms @ 48kHz) prevents React/GC main-thread hiccups from starving mic audio
      const processor = micCtx.createScriptProcessor(2048, 1, 1);
      const muteGain = micCtx.createGain();
      muteGain.gain.value = 0; // Keep graph alive without echoing your own mic into your speakers!

      const inputRate = micCtx.sampleRate || 48000;
      const ratio = inputRate / DEFAULT_SAMPLE_RATE;
      const lpCutoffHz = 6200;
      const lpAlpha = Math.min(1, (2 * Math.PI * lpCutoffHz) / (inputRate + 2 * Math.PI * lpCutoffHz));
      this.micResamplePos = 0;
      this.micPrevSample = 0;
      this.micLpState = 0;
      this.micLastLevelEmitAt = 0;
      this.micPending16k = [];

      processor.onaudioprocess = (ev) => {
        if (this.stopped || !this.micActive || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
          return;
        }
        const input = ev.inputBuffer.getChannelData(0);
        if (!input || input.length === 0) return;

        // Throttle RMS UI meter updates to ~15Hz so React re-renders never choke the audio thread
        const nowMs = performance.now();
        if (nowMs - this.micLastLevelEmitAt >= 65) {
          this.micLastLevelEmitAt = nowMs;
          let sumSq = 0;
          for (let i = 0; i < input.length; i += 4) {
            sumSq += input[i] * input[i];
          }
          const sampledCount = Math.max(1, Math.ceil(input.length / 4));
          const rms = Math.sqrt(sumSq / sampledCount);
          this.callbacks.onMicLevel?.(Math.min(1, rms * 4.5));
        }

        // Smooth continuous anti-aliasing low-pass (~6.2kHz) before downsampling
        const filtered = new Float32Array(input.length);
        let lp = this.micLpState;
        for (let i = 0; i < input.length; i++) {
          lp += lpAlpha * (input[i] - lp);
          filtered[i] = lp;
        }
        this.micLpState = lp;

        // Carry previous boundary sample across callbacks for click-free linear interpolation
        let pos = this.micResamplePos;
        while (pos < filtered.length) {
          const idx = Math.floor(pos);
          const frac = pos - idx;
          const s0 = idx === 0 ? this.micPrevSample : filtered[idx - 1];
          const s1 = filtered[idx];
          const interp = s0 + (s1 - s0) * frac;
          // Gentle soft-limiter prevents harsh digital clipping cracks on loud syllables
          const soft = Math.tanh(interp * 1.15);
          this.micPending16k.push(Math.max(-32768, Math.min(32767, Math.round(soft * 32767))));
          pos += ratio;
        }
        this.micResamplePos = pos - filtered.length;
        this.micPrevSample = filtered[filtered.length - 1];

        // Emit exact 20ms (320-sample / 640-byte) binary PCM16 frames
        while (this.micPending16k.length >= MIC_FRAME_SAMPLES_16K) {
          const frameSamples = this.micPending16k.splice(0, MIC_FRAME_SAMPLES_16K);
          const int16 = new Int16Array(MIC_FRAME_SAMPLES_16K);
          for (let k = 0; k < MIC_FRAME_SAMPLES_16K; k++) {
            int16[k] = frameSamples[k];
          }
          if (this.ws.bufferedAmount < 24000) {
            this.ws.send(int16.buffer);
          }
        }
      };

      source.connect(processor);
      processor.connect(muteGain);
      muteGain.connect(micCtx.destination);

      this.micStream = stream;
      this.micCtx = micCtx;
      this.micSource = source;
      this.micProcessor = processor;
      this.micMuteGain = muteGain;
      this.micActive = true;

      this.ws.send(JSON.stringify({ type: 'mic.state', active: true }));
      this.emitStatus();
      return true;
    } catch (err: any) {
      this.teardownMicNodes();
      this.micActive = false;
      this.callbacks.onMicLevel?.(0);
      const msg =
        err?.name === 'NotAllowedError'
          ? 'Microphone permission denied. Allow mic access in your browser to talk live.'
          : err?.name === 'NotFoundError'
          ? 'No microphone detected on this device.'
          : 'Could not start microphone stream.';
      this.emitStatus(msg);
      return false;
    } finally {
      this.micOpening = false;
    }
  }

  public disableMic(): void {
    this.wantMicAfterOpen = false;
    this.micOpening = false;
    this.teardownMicNodes();
    if (this.micActive) {
      this.micActive = false;
      this.callbacks.onMicLevel?.(0);
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ type: 'mic.state', active: false }));
        } catch {}
      }
      this.emitStatus();
    }
  }

  private teardownMicNodes(): void {
    try {
      if (this.micProcessor) {
        this.micProcessor.onaudioprocess = null;
        this.micProcessor.disconnect();
      }
    } catch {}
    try {
      this.micSource?.disconnect();
    } catch {}
    try {
      this.micMuteGain?.disconnect();
    } catch {}
    if (this.micStream) {
      try {
        this.micStream.getTracks().forEach((t) => t.stop());
      } catch {}
    }
    if (this.micCtx) {
      const ctx = this.micCtx;
      this.micCtx = null;
      void ctx.close().catch(() => {});
    }
    this.micProcessor = null;
    this.micSource = null;
    this.micMuteGain = null;
    this.micStream = null;
    this.micPending16k = [];
    this.micResamplePos = 0;
    this.micPrevSample = 0;
    this.micLpState = 0;
  }

  private playPcm16Buffer(raw: ArrayBuffer): void {
    if (!this.playCtx || this.stopped || raw.byteLength < 2) return;
    if (this.playCtx.state === 'suspended') {
      void this.playCtx.resume().catch(() => {});
    }

    const int16 = new Int16Array(raw, 0, Math.floor(raw.byteLength / 2));
    if (int16.length === 0) return;

    // Continuously resample incoming 16kHz audio to the hardware native rate (44.1kHz/48kHz)
    // carrying boundary state across every packet so browser resamplers never tick every 20ms
    const dstRate = this.playCtx.sampleRate || this.sampleRate;
    const srcRate = this.sampleRate || DEFAULT_SAMPLE_RATE;
    let channelData: Float32Array;
    let audioBuffer: AudioBuffer;

    if (dstRate === srcRate) {
      audioBuffer = this.playCtx.createBuffer(1, int16.length, dstRate);
      channelData = audioBuffer.getChannelData(0);
      for (let i = 0; i < int16.length; i++) {
        channelData[i] = int16[i] / 32768;
      }
      this.playPrevSample = channelData[channelData.length - 1];
      this.playFracPos = 0;
    } else {
      const step = srcRate / dstRate;
      const outSamples: number[] = [];
      let pos = this.playFracPos;
      while (pos < int16.length) {
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const s0 = idx === 0 ? this.playPrevSample : int16[idx - 1] / 32768;
        const s1 = int16[idx] / 32768;
        outSamples.push(s0 + (s1 - s0) * frac);
        pos += step;
      }
      this.playFracPos = pos - int16.length;
      this.playPrevSample = int16[int16.length - 1] / 32768;
      if (outSamples.length === 0) return;

      audioBuffer = this.playCtx.createBuffer(1, outSamples.length, dstRate);
      channelData = audioBuffer.getChannelData(0);
      channelData.set(outSamples);
    }

    const now = this.playCtx.currentTime;
    // Smooth live jitter cushion: 110ms target, absorbs real internet/proxy jitter (15ms..360ms) with zero crackling
    const wasOverflow = this.nextPlayTime > now + 0.36;
    const needsResync = this.nextPlayTime < now + 0.015 || wasOverflow;
    if (needsResync) {
      this.nextPlayTime = now + 0.11;
      // Apply a tiny 3ms cosine fade-in from the previous sample to completely eliminate gap/resync clicks
      const fadeSamples = Math.min(Math.round(dstRate * 0.003), channelData.length);
      const startLevel = wasOverflow ? this.lastPlaySample : 0;
      for (let i = 0; i < fadeSamples; i++) {
        const t = (i + 1) / fadeSamples;
        const w = 0.5 - 0.5 * Math.cos(Math.PI * t);
        channelData[i] = startLevel * (1 - w) + channelData[i] * w;
      }
    }
    this.lastPlaySample = channelData[channelData.length - 1];

    const source = this.playCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.playCtx.destination);
    source.start(this.nextPlayTime);
    this.nextPlayTime += audioBuffer.duration;
  }

  public stop(): void {
    this.stopped = true;
    this.wantMicAfterOpen = false;
    this.disableMic();
    this.connected = false;
    this.listening = false;
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.close(1000);
      } catch {}
      this.ws = null;
    }
    if (this.playCtx) {
      const ctx = this.playCtx;
      this.playCtx = null;
      void ctx.close().catch(() => {});
    }
    this.nextPlayTime = 0;
    this.lastPlaySample = 0;
    this.playPrevSample = 0;
    this.playFracPos = 0;
    this.callId = '';
    this.emitStatus();
  }
}
