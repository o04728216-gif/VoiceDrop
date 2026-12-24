/**
 * Built-in seamless-looping Soft Ambient / Smooth Jazz Hold Music Generator.
 *
 * Produces a warm, mellow, telephone-tuned Rhodes & ambient pad progression (68 BPM, 8 bars, ~28.24s)
 * with circular reverb/echo wrap-around so the loop boundary is completely click-free.
 * Zero external files, zero copyright risk, zero network fetches.
 */

export type HoldMusicCodec = 'pcmu' | 'pcm16';
export type HoldMusicRate = 8000 | 16000 | 24000;

export interface HoldMusicTrack {
  codec: HoldMusicCodec;
  sampleRate: HoldMusicRate;
  /** Encoded loop audio aligned to exact 20ms frames */
  audio: Buffer;
  frameBytes: number;
  totalFrames: number;
  durationMs: number;
  /** Pre-computed soft fade-in multiplier per 20ms frame (~1.2s smooth entrance) */
  fadeInFrames: number;
}

const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

export function encodeLinearToMuLaw(sample: number): number {
  let s = Math.max(-32768, Math.min(32767, Math.round(sample)));
  const sign = s < 0 ? 0x80 : 0;
  if (s < 0) s = -s;
  if (s > MULAW_CLIP) s = MULAW_CLIP;
  s += MULAW_BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (s & expMask) === 0 && exponent > 0; expMask >>= 1) {
    exponent -= 1;
  }
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

// 8-bar calm smooth-jazz progression in F major (68 BPM -> ~3.53s/bar -> ~28.24s total)
interface ChordBar {
  bassMidi: number;
  voicing: number[];
  /** Optional sparse gentle tine notes [beatOffset, midi, velocity] */
  melody?: Array<[number, number, number]>;
}

const PROGRESSION: ChordBar[] = [
  {
    // Fmaj9
    bassMidi: 53, // F3 (audible on phone handsets)
    voicing: [60, 64, 67, 69, 72], // C4 E4 G4 A4 C5
    melody: [
      [1.5, 76, 0.24], // E5
      [3.0, 74, 0.18], // D5
    ],
  },
  {
    // Dm9
    bassMidi: 50, // D3
    voicing: [57, 60, 64, 65, 69], // A3 C4 E4 F4 A4
    melody: [
      [2.0, 72, 0.2], // C5
    ],
  },
  {
    // Bbmaj7#11
    bassMidi: 46, // Bb2
    voicing: [58, 62, 65, 69, 74], // Bb3 D4 F4 A4 D5
    melody: [
      [1.25, 76, 0.17], // E5
      [2.75, 72, 0.22], // C5
    ],
  },
  {
    // C9sus4 -> gentle resolve
    bassMidi: 48, // C3
    voicing: [58, 60, 65, 69, 74], // Bb3 C4 F4 A4 D5
    melody: [
      [2.5, 69, 0.19], // A4
      [3.5, 72, 0.15], // C5
    ],
  },
  {
    // Am7
    bassMidi: 45, // A2
    voicing: [55, 60, 64, 67, 71], // G3 C4 E4 G4 B4
    melody: [
      [1.75, 74, 0.21], // D5
    ],
  },
  {
    // Dm9
    bassMidi: 50, // D3
    voicing: [57, 60, 64, 69, 72], // A3 C4 E4 A4 C5
    melody: [
      [1.0, 76, 0.16], // E5
      [2.75, 74, 0.2], // D5
    ],
  },
  {
    // Gm9
    bassMidi: 43, // G2
    voicing: [55, 58, 62, 65, 69], // G3 Bb3 D4 F4 A4
    melody: [
      [1.5, 70, 0.19], // Bb4
      [3.0, 72, 0.17], // C5
    ],
  },
  {
    // C13sus4 resolving seamlessly back into Fmaj9
    bassMidi: 48, // C3
    voicing: [58, 62, 64, 67, 69], // Bb3 D4 E4 G4 A4
    melody: [
      [2.0, 72, 0.18], // C5
      [3.25, 74, 0.15], // D5
    ],
  },
];

const BPM = 68;
const BEATS_PER_BAR = 4;
const SECONDS_PER_BEAT = 60 / BPM;
const BAR_SECONDS = BEATS_PER_BAR * SECONDS_PER_BEAT;
const TOTAL_SECONDS_RAW = PROGRESSION.length * BAR_SECONDS;

const floatTrackCache = new Map<number, Float32Array>();
const encodedTrackCache = new Map<string, HoldMusicTrack>();

/**
 * Generates the raw seamless-looping mono float buffer at the requested sample rate.
 * Uses circular buffer writes for note tails and feedback echo so loop end -> start is seamless.
 */
function buildSoftAmbientJazzFloat(sampleRate: HoldMusicRate): Float32Array {
  const cached = floatTrackCache.get(sampleRate);
  if (cached) return cached;

  // Snap total length to an exact multiple of 20ms frames for zero-seam packet looping
  const frameSamples = Math.round((sampleRate * 20) / 1000);
  const totalFrames = Math.round((TOTAL_SECONDS_RAW * 1000) / 20);
  const totalSamples = totalFrames * frameSamples;
  const barSamples = totalSamples / PROGRESSION.length;
  const beatSamples = barSamples / BEATS_PER_BAR;

  const dry = new Float32Array(totalSamples);
  const twoPi = Math.PI * 2;

  for (let b = 0; b < PROGRESSION.length; b++) {
    const bar = PROGRESSION[b];
    const barStart = Math.round(b * barSamples);

    // 1. Soft upright-style warm bass tone (slight 2nd harmonic so it stays audible on phone speakers)
    {
      const freq = midiToHz(bar.bassMidi);
      const dur = Math.round(barSamples * 1.15);
      for (let i = 0; i < dur; i++) {
        const t = i / sampleRate;
        const attack = Math.min(1, t / 0.045);
        const env = attack * Math.exp(-t * 0.95);
        const s =
          (Math.sin(twoPi * freq * t) * 0.72 + Math.sin(twoPi * freq * 2 * t) * 0.28) *
          env *
          0.22;
        dry[(barStart + i) % totalSamples] += s;
      }
    }

    // 2. Warm strummed Rhodes electric piano chord + silky ambient pad swell
    bar.voicing.forEach((midi, voiceIdx) => {
      const freq = midiToHz(midi);
      const strumOffset = Math.round(voiceIdx * 0.028 * sampleRate);
      const noteStart = barStart + strumOffset;
      const dur = Math.round(barSamples * 1.45);
      const voiceGain = 0.095 / Math.sqrt(bar.voicing.length / 3.5);
      const phaseOffset = voiceIdx * 0.41;

      for (let i = 0; i < dur; i++) {
        const t = i / sampleRate;
        // Rhodes tine body + gentle bell bloom
        const attackR = Math.min(1, t / 0.032);
        const envR = attackR * Math.exp(-t * 0.78);
        const bellEnv = attackR * Math.exp(-t * 3.4);
        const tremolo = 0.9 + 0.1 * Math.sin(twoPi * 2.8 * t + phaseOffset);
        const rhodes =
          (Math.sin(twoPi * freq * t) +
            0.22 * Math.sin(twoPi * freq * 2 * t) * bellEnv +
            0.06 * Math.sin(twoPi * freq * 3 * t) * bellEnv) *
          envR *
          tremolo *
          voiceGain;

        // Slow breathy ambient pad layer underneath
        const padFadeIn = Math.sin(Math.min(1, t / 0.95) * (Math.PI / 2));
        const padFadeOut = t > (barSamples / sampleRate) * 0.85
          ? Math.max(0, 1 - (t - (barSamples / sampleRate) * 0.85) / 1.8)
          : 1;
        const padEnv = padFadeIn * padFadeOut;
        // Micro-detuned pair for lush chorus warmth
        const pad =
          0.5 *
          (Math.sin(twoPi * freq * 0.9985 * t + phaseOffset) +
            Math.sin(twoPi * freq * 1.0015 * t - phaseOffset)) *
          padEnv *
          0.032;

        dry[(noteStart + i) % totalSamples] += rhodes + pad;
      }
    });

    // 3. Sparse delicate electric-piano melody plinks
    if (bar.melody) {
      for (const [beatOff, midi, vel] of bar.melody) {
        const freq = midiToHz(midi);
        const start = barStart + Math.round(beatOff * beatSamples);
        const dur = Math.round(sampleRate * 2.4);
        for (let i = 0; i < dur; i++) {
          const t = i / sampleRate;
          const attack = Math.min(1, t / 0.018);
          const env = attack * Math.exp(-t * 1.65);
          const tine =
            (Math.sin(twoPi * freq * t) + 0.16 * Math.sin(twoPi * freq * 2 * t) * Math.exp(-t * 5)) *
            env *
            vel *
            0.38;
          dry[(start + i) % totalSamples] += tine;
        }
      }
    }
  }

  // 4. Circular warm reverb/echo wash (wraps cleanly around loop boundary!)
  const wet = new Float32Array(totalSamples);
  const taps = [
    { delaySamples: Math.round(sampleRate * 0.24), gain: 0.28 },
    { delaySamples: Math.round(sampleRate * 0.39), gain: 0.2 },
    { delaySamples: Math.round(sampleRate * 0.63), gain: 0.13 },
    { delaySamples: Math.round(sampleRate * 0.91), gain: 0.08 },
  ];
  for (let i = 0; i < totalSamples; i++) {
    let echo = 0;
    for (const tap of taps) {
      const idx = (i - tap.delaySamples + totalSamples) % totalSamples;
      echo += dry[idx] * tap.gain;
    }
    wet[i] = dry[i] * 0.82 + echo;
  }

  // 5. Two-pass gentle telephony-tuned bandpass (warm low-pass ~2.6kHz, gentle high-pass ~165Hz)
  const lpAlpha = Math.min(1, (twoPi * 2600) / (sampleRate + twoPi * 2600));
  const hpCoeff = sampleRate / (sampleRate + twoPi * 165);
  let lpState = 0;
  let hpPrevX = 0;
  let hpPrevY = 0;

  // Warm-up pass over last 0.5s so filter starts completely steady at sample 0
  const warmup = Math.min(totalSamples, Math.round(sampleRate * 0.5));
  for (let i = totalSamples - warmup; i < totalSamples; i++) {
    const x = wet[i];
    lpState += lpAlpha * (x - lpState);
    const y = hpCoeff * (hpPrevY + lpState - hpPrevX);
    hpPrevX = lpState;
    hpPrevY = y;
  }

  const out = new Float32Array(totalSamples);
  let peak = 0;
  for (let i = 0; i < totalSamples; i++) {
    const x = wet[i];
    lpState += lpAlpha * (x - lpState);
    const y = hpCoeff * (hpPrevY + lpState - hpPrevX);
    hpPrevX = lpState;
    hpPrevY = y;
    out[i] = y;
    const abs = Math.abs(y);
    if (abs > peak) peak = abs;
  }

  // 6. Gentle background hold leveling: soft tanh warmth + calm listening ceiling (0.34 peak)
  const targetPeak = 0.34;
  const norm = peak > 0.001 ? targetPeak / peak : 1;
  for (let i = 0; i < totalSamples; i++) {
    out[i] = Math.tanh(out[i] * norm * 1.15) * 0.92;
  }

  floatTrackCache.set(sampleRate, out);
  return out;
}

/**
 * Returns the cached encoded seamless-loop hold music buffer for a given telephony codec & rate.
 */
export function getHoldMusicTrack(
  codec: HoldMusicCodec,
  sampleRate: HoldMusicRate
): HoldMusicTrack {
  const effectiveRate: HoldMusicRate = codec === 'pcmu' ? 8000 : sampleRate;
  const key = `${codec}:${effectiveRate}`;
  const existing = encodedTrackCache.get(key);
  if (existing) return existing;

  const floats = buildSoftAmbientJazzFloat(effectiveRate);
  const bytesPerSample = codec === 'pcmu' ? 1 : 2;
  const frameSamples = Math.round((effectiveRate * 20) / 1000);
  const frameBytes = frameSamples * bytesPerSample;
  const totalFrames = Math.floor(floats.length / frameSamples);
  const audio = Buffer.allocUnsafe(totalFrames * frameBytes);

  if (codec === 'pcmu') {
    for (let i = 0; i < totalFrames * frameSamples; i++) {
      audio[i] = encodeLinearToMuLaw(floats[i] * 32767);
    }
  } else {
    for (let i = 0; i < totalFrames * frameSamples; i++) {
      const clamped = Math.max(-1, Math.min(1, floats[i]));
      audio.writeInt16LE(Math.round(clamped * 32767), i * 2);
    }
  }

  const track: HoldMusicTrack = {
    codec,
    sampleRate: effectiveRate,
    audio,
    frameBytes,
    totalFrames,
    durationMs: totalFrames * 20,
    fadeInFrames: 60, // 1.2s silky fade-in after "Kindly hold..." finishes
  };
  encodedTrackCache.set(key, track);
  return track;
}

/**
 * Returns a standard WAV preview buffer of the exact built-in soft ambient/jazz track
 * so operators can audition it directly in the browser before a call.
 */
export function getHoldMusicPreviewWav(): Buffer {
  const sampleRate: HoldMusicRate = 16000;
  const floats = buildSoftAmbientJazzFloat(sampleRate);
  const dataBytes = floats.length * 2;
  const wav = Buffer.allocUnsafe(44 + dataBytes);

  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16); // PCM chunk size
  wav.writeUInt16LE(1, 20); // PCM linear
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28); // byte rate
  wav.writeUInt16LE(2, 32); // block align
  wav.writeUInt16LE(16, 34); // bits per sample
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < floats.length; i++) {
    const clamped = Math.max(-1, Math.min(1, floats[i]));
    wav.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return wav;
}

/**
 * Scales a single 20ms telephony frame by gain (0..1) for smooth fade-in / fade-out without clicks.
 */
export function scaleHoldMusicFrame(
  frame: Buffer,
  codec: HoldMusicCodec,
  gain: number
): Buffer {
  if (gain >= 0.995) return frame;
  const out = Buffer.allocUnsafe(frame.length);
  if (codec === 'pcmu') {
    for (let i = 0; i < frame.length; i++) {
      // Fast ITU-T G.711 u-law decode -> scale -> re-encode
      const u = (~frame[i]) & 0xff;
      const sign = u & 0x80;
      const exp = (u >> 4) & 0x07;
      const mant = u & 0x0f;
      let mag = ((mant << 3) + MULAW_BIAS) << exp;
      mag -= MULAW_BIAS;
      const lin = sign ? -mag : mag;
      out[i] = encodeLinearToMuLaw(lin * gain);
    }
  } else {
    const count = frame.length >> 1;
    for (let i = 0; i < count; i++) {
      const s = frame.readInt16LE(i * 2);
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * gain))), i * 2);
    }
  }
  return out;
}
