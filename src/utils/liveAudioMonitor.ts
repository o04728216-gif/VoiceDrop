import { getDeviceId } from './deviceSession';

const DEFAULT_SAMPLE_RATE = 16000;
const MIC_FRAME_SAMPLES_16K = 320; // 20ms @ 16kHz mono PCM16 (640 bytes)
const PLAY_RING_CAPACITY = DEFAULT_SAMPLE_RATE * 2; // 2.0s circular Float32 jitter buffer

/**
 * Tiny stateful Direct Form I biquad filter for browser mic anti-aliasing & DC/rumble removal.
 */
class BrowserBiquad {
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  constructor(b0: number, b1: number, b2: number, a1: number, a2: number) {
    this.b0 = b0;
    this.b1 = b1;
    this.b2 = b2;
    this.a1 = a1;
    this.a2 = a2;
  }

  public static lowPass(sampleRate: number, cutoffHz: number, q = Math.SQRT1_2): BrowserBiquad {
    const safeCutoff = Math.max(40, Math.min(cutoffHz, sampleRate * 0.48));
    const w0 = (2 * Math.PI * safeCutoff) / sampleRate;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    return new BrowserBiquad(
      ((1 - cosW0) / 2) / a0,
      (1 - cosW0) / a0,
      ((1 - cosW0) / 2) / a0,
      (-2 * cosW0) / a0,
      (1 - alpha) / a0
    );
  }

  public static highPass(sampleRate: number, cutoffHz: number, q = Math.SQRT1_2): BrowserBiquad {
    const safeCutoff = Math.max(20, Math.min(cutoffHz, sampleRate * 0.45));
    const w0 = (2 * Math.PI * safeCutoff) / sampleRate;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    return new BrowserBiquad(
      ((1 + cosW0) / 2) / a0,
      -(1 + cosW0) / a0,
      ((1 + cosW0) / 2) / a0,
      (-2 * cosW0) / a0,
      (1 - alpha) / a0
    );
  }

  public process(x: number): number {
    const y =
      this.b0 * x +
      this.b1 * this.x1 +
      this.b2 * this.x2 -
      this.a1 * this.y1 -
      this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = Number.isFinite(y) ? y : 0;
    return this.y1;
  }
}

function cleanSoftLimit(sample: number, knee = 0.65, ceiling = 0.85): number {
  const abs = Math.abs(sample);
  if (abs <= knee) return sample;
  const headroom = Math.max(0.01, ceiling - knee);
  const limited = knee + headroom * Math.tanh((abs - knee) / headroom);
  return sample < 0 ? -limited : limited;
}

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
 *   - Listen Live: continuous circular ring-buffer playback pulled by a single hardware-clocked
 *     audio processor with Catmull-Rom cubic upsampling, 140ms jitter cushion, and click-free underrun fade
 *   - Talk Live: steady ~21ms microphone capture with echo cancellation, 110Hz HPF, 3.6kHz Butterworth LPF,
 *     and thresholded soft-limiting streamed cleanly as 20ms 16kHz PCM16 frames
 */
export class LiveAudioMonitor {
  private ws: WebSocket | null = null;
  private playCtx: AudioContext | null = null;
  private playNode: ScriptProcessorNode | null = null;
  private playKeepAliveSource: ConstantSourceNode | null = null;
  private playKeepAliveGain: GainNode | null = null;

  // Continuous playback ring buffer (zero per-packet AudioBufferSourceNode allocations!)
  private playRing = new Float32Array(PLAY_RING_CAPACITY);
  private playReadPos = 0; // Fractional sample position inside playRing
  private playWritePos = 0; // Integer sample index inside playRing
  private playBufferedSamples = 0;
  private playPrimed = false;
  private playLastOut = 0;
  private playFadeInRemaining = 0;
  private playFadeInTotal = 1;
  private playFadeFrom = 0;

  private micCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micProcessor: ScriptProcessorNode | null = null;
  private micMuteGain: GainNode | null = null;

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
  private micHp: BrowserBiquad | null = null;
  private micLp: BrowserBiquad | null = null;
  private micLastLevelEmitAt = 0;
  private micPending16k: number[] = [];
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

  private resetPlayBuffer(): void {
    this.playRing.fill(0);
    this.playReadPos = 0;
    this.playWritePos = 0;
    this.playBufferedSamples = 0;
    this.playPrimed = false;
    this.playLastOut = 0;
    this.playFadeInRemaining = 0;
    this.playFadeFrom = 0;
  }

  private ensurePlayContext(): AudioContext | null {
    if (this.playCtx && this.playNode) {
      if (this.playCtx.state === 'suspended') {
        void this.playCtx.resume().catch(() => {});
      }
      return this.playCtx;
    }
    try {
      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtxCtor();
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }

      // Single continuous pull node keeps hardware clock locked with zero GC or seam clicks
      const node = ctx.createScriptProcessor(1024, 1, 1);
      const keepAliveGain = ctx.createGain();
      keepAliveGain.gain.value = 0;
      let keepAliveSource: ConstantSourceNode | null = null;
      if (typeof ctx.createConstantSource === 'function') {
        keepAliveSource = ctx.createConstantSource();
        keepAliveSource.offset.value = 0;
        keepAliveSource.connect(keepAliveGain);
        keepAliveSource.start();
      }

      node.onaudioprocess = (ev) => {
        const out = ev.outputBuffer.getChannelData(0);
        if (!out || out.length === 0) return;

        if (this.stopped || !this.listening) {
          this.decayToSilence(out);
          return;
        }

        const srcRate = this.sampleRate || DEFAULT_SAMPLE_RATE;
        const dstRate = ctx.sampleRate || srcRate;
        const step = srcRate / dstRate;

        // Wait for calm 140ms cushion on start or after genuine empty underrun
        const primeSamples = Math.round(srcRate * 0.14);
        if (!this.playPrimed) {
          if (this.playBufferedSamples >= primeSamples) {
            this.playPrimed = true;
            this.playFadeFrom = this.playLastOut;
            this.playFadeInTotal = Math.max(16, Math.round(dstRate * 0.004));
            this.playFadeInRemaining = this.playFadeInTotal;
          } else {
            this.decayToSilence(out);
            return;
          }
        }

        for (let i = 0; i < out.length; i++) {
          // Keep at least 2 samples ahead for Catmull-Rom cubic interpolation
          if (this.playBufferedSamples < 3) {
            // Genuine underrun: decay gently to zero with zero click and re-prime
            this.playPrimed = false;
            this.playLastOut *= 0.985;
            out[i] = Math.abs(this.playLastOut) < 0.0002 ? 0 : this.playLastOut;
            continue;
          }

          const idx1 = Math.floor(this.playReadPos);
          const t = this.playReadPos - idx1;
          const p0 = this.playRing[(idx1 - 1 + PLAY_RING_CAPACITY) % PLAY_RING_CAPACITY];
          const p1 = this.playRing[idx1 % PLAY_RING_CAPACITY];
          const p2 = this.playRing[(idx1 + 1) % PLAY_RING_CAPACITY];
          const p3 = this.playRing[(idx1 + 2) % PLAY_RING_CAPACITY];

          const a0 = -0.5 * p0 + 1.5 * p1 - 1.5 * p2 + 0.5 * p3;
          const a1 = p0 - 2.5 * p1 + 2.0 * p2 - 0.5 * p3;
          const a2 = -0.5 * p0 + 0.5 * p2;
          let sample = ((a0 * t + a1) * t + a2) * t + p1;

          if (this.playFadeInRemaining > 0) {
            const progress = 1 - (this.playFadeInRemaining - 1) / this.playFadeInTotal;
            const w = 0.5 - 0.5 * Math.cos(Math.PI * progress);
            sample = this.playFadeFrom * (1 - w) + sample * w;
            this.playFadeInRemaining -= 1;
          }

          out[i] = Math.max(-1, Math.min(1, sample));
          this.playLastOut = out[i];

          const prevFloor = idx1;
          this.playReadPos += step;
          if (this.playReadPos >= PLAY_RING_CAPACITY) {
            this.playReadPos -= PLAY_RING_CAPACITY;
          }
          const newFloor = Math.floor(this.playReadPos);
          const consumed =
            newFloor >= prevFloor
              ? newFloor - prevFloor
              : PLAY_RING_CAPACITY - prevFloor + newFloor;
          if (consumed > 0) {
            this.playBufferedSamples = Math.max(0, this.playBufferedSamples - consumed);
          }
        }
      };

      keepAliveGain.connect(node);
      node.connect(ctx.destination);

      this.playCtx = ctx;
      this.playNode = node;
      this.playKeepAliveGain = keepAliveGain;
      this.playKeepAliveSource = keepAliveSource;
      return ctx;
    } catch {
      return null;
    }
  }

  private decayToSilence(out: Float32Array): void {
    let last = this.playLastOut;
    for (let i = 0; i < out.length; i++) {
      if (Math.abs(last) < 0.0002) {
        out[i] = 0;
        last = 0;
      } else {
        last *= 0.985;
        out[i] = last;
      }
    }
    this.playLastOut = last;
  }

  private teardownPlayNodes(): void {
    try {
      if (this.playNode) {
        this.playNode.onaudioprocess = null;
        this.playNode.disconnect();
      }
    } catch {}
    try {
      this.playKeepAliveSource?.stop();
      this.playKeepAliveSource?.disconnect();
    } catch {}
    try {
      this.playKeepAliveGain?.disconnect();
    } catch {}
    if (this.playCtx) {
      const ctx = this.playCtx;
      this.playCtx = null;
      void ctx.close().catch(() => {});
    }
    this.playNode = null;
    this.playKeepAliveGain = null;
    this.playKeepAliveSource = null;
    this.resetPlayBuffer();
  }

  public start(callId: string, options?: { listen?: boolean }): void {
    if (!callId || typeof window === 'undefined') return;
    if (this.ws && this.callId === callId && !this.stopped) {
      if (options?.listen !== undefined) {
        this.setListening(options.listen);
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
          this.enqueuePcm16Buffer(event.data);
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
      this.resetPlayBuffer();
      this.ensurePlayContext();
    } else {
      this.resetPlayBuffer();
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
      // 1024 samples (~21.3ms @ 48kHz) streams ~1 steady frame per callback instead of 42ms double-bursts!
      const processor = micCtx.createScriptProcessor(1024, 1, 1);
      const muteGain = micCtx.createGain();
      muteGain.gain.value = 0; // Keep graph alive without echoing your own mic into your speakers!

      const inputRate = micCtx.sampleRate || 48000;
      const ratio = inputRate / DEFAULT_SAMPLE_RATE;
      this.micHp = BrowserBiquad.highPass(inputRate, 110);
      this.micLp = BrowserBiquad.lowPass(inputRate, 3600);
      this.micResamplePos = 0;
      this.micPrevSample = 0;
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

        // Stateful telephony conditioning (110Hz HPF strips pops/rumble; 3.6kHz Butterworth LPF kills aliasing)
        const filtered = new Float32Array(input.length);
        const hp = this.micHp;
        const lp = this.micLp;
        for (let i = 0; i < input.length; i++) {
          let s = input[i];
          if (hp) s = hp.process(s);
          if (lp) s = lp.process(s);
          filtered[i] = s;
        }

        // Carry previous boundary sample across callbacks for click-free linear interpolation
        let pos = this.micResamplePos;
        while (pos < filtered.length) {
          const idx = Math.floor(pos);
          const frac = pos - idx;
          const s0 = idx === 0 ? this.micPrevSample : filtered[idx - 1];
          const s1 = filtered[idx];
          const interp = s0 + (s1 - s0) * frac;
          const clean = cleanSoftLimit(interp, 0.65, 0.85);
          this.micPending16k.push(Math.max(-32768, Math.min(32767, Math.round(clean * 32767))));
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
    this.micHp = null;
    this.micLp = null;
  }

  private enqueuePcm16Buffer(raw: ArrayBuffer): void {
    if (this.stopped || raw.byteLength < 2) return;
    if (!this.playCtx) {
      this.ensurePlayContext();
    } else if (this.playCtx.state === 'suspended') {
      void this.playCtx.resume().catch(() => {});
    }

    const int16 = new Int16Array(raw, 0, Math.floor(raw.byteLength / 2));
    if (int16.length === 0) return;

    const srcRate = this.sampleRate || DEFAULT_SAMPLE_RATE;
    const maxBufferSamples = Math.round(srcRate * 0.48); // 480ms ceiling
    const targetTrimSamples = Math.round(srcRate * 0.22); // 220ms calm cushion after extreme stall

    for (let i = 0; i < int16.length; i++) {
      this.playRing[this.playWritePos] = int16[i] / 32768;
      this.playWritePos = (this.playWritePos + 1) % PLAY_RING_CAPACITY;
      if (this.playBufferedSamples < PLAY_RING_CAPACITY - 4) {
        this.playBufferedSamples += 1;
      } else {
        this.playReadPos = (this.playReadPos + 1) % PLAY_RING_CAPACITY;
      }
    }

    // If a network stall dumped a huge burst (>480ms), glide read pointer forward with a 10ms crossfade
    if (this.playBufferedSamples > maxBufferSamples) {
      const skip = this.playBufferedSamples - targetTrimSamples;
      this.playReadPos = (this.playReadPos + skip) % PLAY_RING_CAPACITY;
      this.playBufferedSamples -= skip;
      const dstRate = this.playCtx?.sampleRate || srcRate;
      this.playFadeFrom = this.playLastOut;
      this.playFadeInTotal = Math.max(32, Math.round(dstRate * 0.01));
      this.playFadeInRemaining = this.playFadeInTotal;
    }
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
    this.teardownPlayNodes();
    this.callId = '';
    this.emitStatus();
  }
}
