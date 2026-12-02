import React, { useState, useEffect, useCallback } from 'react';
import {
  Trash2,
  Play,
  FileCode,
} from 'lucide-react';
import { playDtmfTone } from '../utils/audioTones';

interface KeypadLabViewProps {
  soundEnabled: boolean;
}

interface DtmfKeyData {
  digit: string;
  sub: string;
  lowFreq: number;
  highFreq: number;
}

const DTMF_KEYS: DtmfKeyData[] = [
  { digit: '1', sub: '', lowFreq: 697, highFreq: 1209 },
  { digit: '2', sub: 'ABC', lowFreq: 697, highFreq: 1336 },
  { digit: '3', sub: 'DEF', lowFreq: 697, highFreq: 1477 },
  { digit: '4', sub: 'GHI', lowFreq: 770, highFreq: 1209 },
  { digit: '5', sub: 'JKL', lowFreq: 770, highFreq: 1336 },
  { digit: '6', sub: 'MNO', lowFreq: 770, highFreq: 1477 },
  { digit: '7', sub: 'PQRS', lowFreq: 852, highFreq: 1209 },
  { digit: '8', sub: 'TUV', lowFreq: 852, highFreq: 1336 },
  { digit: '9', sub: 'WXYZ', lowFreq: 852, highFreq: 1477 },
  { digit: '*', sub: '', lowFreq: 941, highFreq: 1209 },
  { digit: '0', sub: '+', lowFreq: 941, highFreq: 1336 },
  { digit: '#', sub: '', lowFreq: 941, highFreq: 1477 },
];

export const KeypadLabView: React.FC<KeypadLabViewProps> = ({ soundEnabled }) => {
  const [dialedSequence, setDialedSequence] = useState<string>('1234');
  const [activeKey, setActiveKey] = useState<DtmfKeyData | null>(DTMF_KEYS[0]);
  const [isPlayingSeq, setIsPlayingSeq] = useState(false);

  const handleKeyPress = useCallback(
    (key: DtmfKeyData) => {
      setActiveKey(key);
      setDialedSequence((prev) => (prev.length < 20 ? prev + key.digit : prev));
      if (soundEnabled) {
        playDtmfTone(key.digit, 250);
      }
    },
    [soundEnabled]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === 'Backspace') {
        setDialedSequence((prev) => prev.slice(0, -1));
        return;
      }

      const matched = DTMF_KEYS.find((k) => k.digit === e.key);
      if (matched) {
        e.preventDefault();
        handleKeyPress(matched);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleKeyPress]);

  const playSequence = async () => {
    if (!dialedSequence || isPlayingSeq) return;
    setIsPlayingSeq(true);
    for (let i = 0; i < dialedSequence.length; i++) {
      const char = dialedSequence[i];
      const match = DTMF_KEYS.find((k) => k.digit === char);
      if (match) {
        setActiveKey(match);
        if (soundEnabled) {
          playDtmfTone(char, 180);
        }
      }
      await new Promise((r) => setTimeout(r, 260));
    }
    setIsPlayingSeq(false);
  };

  return (
    <div className="space-y-6 max-w-6xl mx-auto">
      {/* Intro Header */}
      <div className="bg-deep-teal-card border border-teal-line rounded-xl p-5 lg:p-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-extrabold text-ice-white tracking-tight mb-1">
              DTMF Dual-Tone Multi-Frequency Lab
            </h2>
            <p className="text-xs text-cream/80 max-w-2xl leading-relaxed">
              Dual-Tone Multi-Frequency (DTMF) signaling mixes two sine waves (one Low Group row frequency and one High Group column frequency) across telephony switches to register digits without human audio interference.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className="text-xs text-custard font-mono">ITU-T Q.23 Standard</span>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Interactive Keypad Matrix (5 cols) */}
        <div className="lg:col-span-5 bg-deep-teal-card border border-teal-line rounded-xl p-5">
          {/* Dialed Display Bar */}
          <div className="mb-4 p-3.5 bg-tuxedo border border-teal-line rounded-lg flex items-center justify-between">
            <div>
              <span className="text-[11px] text-custard/80 font-mono block">Dialed Digits Buffer</span>
              <span className="text-xl font-bold font-mono tabular-nums text-ice-white tracking-widest min-h-[28px] block">
                {dialedSequence || <span className="text-subtle-teal">_ _ _ _</span>}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={playSequence}
                disabled={isPlayingSeq || !dialedSequence}
                className="p-2 rounded-lg bg-signal-orange hover:bg-signal-orange-hover text-tuxedo disabled:opacity-50 transition-colors cursor-pointer"
                title="Play Audio Sequence"
              >
                <Play className="w-4 h-4 fill-current" />
              </button>
              <button
                type="button"
                onClick={() => setDialedSequence('')}
                className="p-2 rounded-lg bg-deep-teal hover:bg-bordeaux text-cream hover:text-ice-white border border-teal-line transition-colors cursor-pointer"
                title="Clear Sequence"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* 4x3 Telephone Dialpad Grid */}
          <div className="grid grid-cols-3 gap-2.5 max-w-xs mx-auto mb-4">
            {DTMF_KEYS.map((k) => {
              const isSelected = activeKey?.digit === k.digit;

              return (
                <button
                  key={k.digit}
                  type="button"
                  onClick={() => handleKeyPress(k)}
                  className={`relative p-3.5 rounded-xl border flex flex-col items-center justify-center transition-colors cursor-pointer active:scale-95 select-none ${
                    isSelected
                      ? 'bg-signal-orange text-tuxedo border-lemon shadow-sm'
                      : 'bg-tuxedo hover:bg-petrol/60 border-teal-line text-ice-white'
                  }`}
                >
                  <span className="text-xl font-bold font-mono tabular-nums">{k.digit}</span>
                  <span
                    className={`text-[10px] tracking-widest font-semibold h-3.5 ${
                      isSelected ? 'text-tuxedo/80' : 'text-custard/80'
                    }`}
                  >
                    {k.sub || ' '}
                  </span>
                  <span
                    className={`text-[9px] font-mono tabular-nums mt-0.5 ${
                      isSelected ? 'text-tuxedo/75' : 'text-muted-mist/75'
                    }`}
                  >
                    {k.lowFreq}/{k.highFreq}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="text-center text-xs text-muted-mist">
            Click keys or use your keyboard to trigger dual-tone synthesis
          </div>
        </div>

        {/* Right: Frequency Breakdown & Twilio Gather Specs (7 cols) */}
        <div className="lg:col-span-7 space-y-4">
          {/* Active Key Frequency Card */}
          {activeKey && (
            <div className="bg-deep-teal-card border border-teal-line rounded-xl p-5">
              <div className="flex items-center justify-between pb-3 mb-4 border-b border-teal-line">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-lg bg-signal-orange text-tuxedo font-extrabold font-mono text-xl flex items-center justify-center">
                    {activeKey.digit}
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-ice-white">
                      Key [{activeKey.digit}] Frequency Synthesizer
                    </h3>
                    <p className="text-xs text-cream/75">
                      Dual harmonic superposition breakdown
                    </p>
                  </div>
                </div>

                <div className="text-xs font-mono tabular-nums font-semibold text-lemon">
                  {activeKey.lowFreq} Hz + {activeKey.highFreq} Hz
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 mb-4">
                <div className="p-3 bg-tuxedo rounded-lg border border-teal-line">
                  <span className="text-[11px] font-semibold text-muted-mist block">
                    Row Frequency (Low Group)
                  </span>
                  <span className="text-lg font-mono tabular-nums font-bold text-petrol-mist">
                    {activeKey.lowFreq} Hz
                  </span>
                  <p className="text-[11px] text-cream/70 mt-1">Oscillator 1 (Sine wave)</p>
                </div>

                <div className="p-3 bg-tuxedo rounded-lg border border-teal-line">
                  <span className="text-[11px] font-semibold text-muted-mist block">
                    Column Frequency (High Group)
                  </span>
                  <span className="text-lg font-mono tabular-nums font-bold text-custard">
                    {activeKey.highFreq} Hz
                  </span>
                  <p className="text-[11px] text-cream/70 mt-1">Oscillator 2 (Sine wave)</p>
                </div>
              </div>

              {/* Graphical representation */}
              <div className="p-3 bg-tuxedo rounded-lg border border-teal-line text-xs text-cream">
                <div className="flex items-center justify-between mb-2">
                  <span className="font-semibold text-ice-white">Combined Waveform Formula</span>
                  <span className="font-mono tabular-nums text-petrol-mist text-[11px]">
                    f(t) = sin(2π · {activeKey.lowFreq}t) + sin(2π · {activeKey.highFreq}t)
                  </span>
                </div>
                <div className="h-6 w-full flex items-center gap-0.5 overflow-hidden">
                  {Array.from({ length: 48 }).map((_, i) => {
                    const val = Math.sin((i / 48) * Math.PI * 4) * Math.cos((i / 48) * Math.PI * 8);
                    const height = Math.max(4, Math.abs(val) * 22);
                    return (
                      <span
                        key={i}
                        className={`flex-1 rounded-full ${
                          i % 2 === 0 ? 'bg-signal-orange' : 'bg-petrol-mist'
                        }`}
                        style={{ height: `${height}px` }}
                      ></span>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* Twilio Gather Verb Integration Guide */}
          <div className="bg-deep-teal-card border border-teal-line rounded-xl p-5">
            <div className="flex items-center gap-2 mb-2">
              <FileCode className="w-4 h-4 text-custard" />
              <h4 className="text-sm font-bold text-ice-white">
                How Carriers Capture DTMF via &lt;Gather&gt;
              </h4>
            </div>

            <p className="text-xs text-cream/80 leading-relaxed mb-3">
              When an outbound voice call is placed, the voice gateway responds with instructions containing the <code className="text-lemon font-mono">&lt;Gather&gt;</code> verb. While the text-to-speech message is spoken, the PSTN gateway continuously listens for Dual-Tone Multi-Frequency tones from the recipient&apos;s dial pad.
            </p>

            <pre className="p-3 rounded-lg bg-tuxedo border border-teal-line text-[11px] font-mono text-petrol-mist overflow-x-auto leading-relaxed">
{`<Gather input="dtmf speech" numDigits="1" timeout="10" action="/api/twiml/gather">
  <Say voice="Polly.Joanna">
    Please press 1 to confirm, or 2 to reschedule.
  </Say>
</Gather>`}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
};
