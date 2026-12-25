import React, { useRef, useEffect, useState } from 'react';
import {
  Activity,
  PhoneOff,
  Volume2,
  CheckCircle2,
  Clock,
  Radio,
  FileCode,
  Copy,
  Check,
  Smartphone,
  AlertTriangle,
  KeyRound,
  ShieldCheck,
  RotateCcw,
  PauseCircle,
  Send,
  Voicemail,
  UserCheck,
  Mic,
  MicOff,
  Headphones,
  VolumeX,
  Music,
  Square,
  Trash2,
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { CallSession, CallStatus } from '../types/telephony';
import { CompactAudioPlayer, formatAudioBytes } from './CompactAudioPlayer';

const celebratedSessions = new Set<string>();

interface LiveSessionFeedProps {
  session: CallSession | null;
  onEndCall: () => void;
  onOpenSimulator: () => void;
  onOperatorAction?: (
    action:
      | 'approve'
      | 'reject'
      | 'hold'
      | 'stop_hold_music'
      | 'incorrect_prompt'
      | 'custom_cue'
      | 'start_human_greeting',
    customMessage?: string
  ) => Promise<any>;
  canUseTwoWayLiveAudio?: boolean;
  listenLiveActive?: boolean;
  liveMicActive?: boolean;
  liveMicLevel?: number;
  liveAudioError?: string | null;
  onToggleListenLive?: () => void;
  onToggleLiveMic?: () => void;
  onDeleteRecording?: (
    callId: string
  ) => Promise<{ success: boolean; freedBytes?: number; error?: string }>;
}

export const LiveSessionFeed: React.FC<LiveSessionFeedProps> = ({
  session,
  onEndCall,
  onOpenSimulator,
  onOperatorAction,
  canUseTwoWayLiveAudio = false,
  listenLiveActive = false,
  liveMicActive = false,
  liveMicLevel = 0,
  liveAudioError = null,
  onToggleListenLive,
  onToggleLiveMic,
  onDeleteRecording,
}) => {
  const [copied, setCopied] = useState(false);
  const [showTwimlModal, setShowTwimlModal] = useState(false);
  const [customCueText, setCustomCueText] = useState('');
  const [isSendingCue, setIsSendingCue] = useState(false);
  const [confirmDeleteRec, setConfirmDeleteRec] = useState(false);
  const [isDeletingRec, setIsDeletingRec] = useState(false);
  const [deleteRecNotice, setDeleteRecNotice] = useState<string | null>(null);
  const eventsContainerRef = useRef<HTMLDivElement>(null);
  const speechContainerRef = useRef<HTMLDivElement>(null);

  // Pre-register already-completed sessions on mount/load so historical records don't fire confetti
  useEffect(() => {
    setConfirmDeleteRec(false);
    setDeleteRecNotice(null);
    if (
      session?.id &&
      (session.status === 'completed' || session.codeStatus === 'valid')
    ) {
      celebratedSessions.add(`${session.id}-${session.approvedCount || 0}`);
    }
  }, [session?.id]);

  // Trigger celebration confetti once per approved code
  useEffect(() => {
    if (!session?.id) return;
    const key = `${session.id}-${session.approvedCount || 0}`;
    if (session.codeStatus === 'valid' && !celebratedSessions.has(key)) {
      celebratedSessions.add(key);
      try {
        confetti({
          particleCount: 45,
          spread: 60,
          origin: { y: 0.6 },
          colors: ['#6366f1', '#10b981', '#38bdf8', '#f59e0b'],
        });
      } catch (e) {
        // Fallback
      }
    }
  }, [session?.id, session?.codeStatus, session?.approvedCount]);

  // Scroll ONLY the inner feed container (never scrollIntoView, which yanks the whole browser page down!)
  useEffect(() => {
    const el = eventsContainerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [session?.events?.length]);

  useEffect(() => {
    const el = speechContainerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [session?.speechTranscripts?.length, session?.capturedSpeech]);

  const handleToggleListenLive = () => {
    onToggleListenLive?.();
  };

  const handleToggleLiveMic = () => {
    onToggleLiveMic?.();
  };

  const [isPreviewingHoldMusic, setIsPreviewingHoldMusic] = useState(false);
  const holdPreviewRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    return () => {
      if (holdPreviewRef.current) {
        holdPreviewRef.current.pause();
        holdPreviewRef.current = null;
      }
    };
  }, []);

  const handleToggleHoldMusicPreview = () => {
    if (isPreviewingHoldMusic) {
      holdPreviewRef.current?.pause();
      if (holdPreviewRef.current) holdPreviewRef.current.currentTime = 0;
      setIsPreviewingHoldMusic(false);
      return;
    }
    if (!holdPreviewRef.current) {
      const audio = new Audio('/api/hold-music/preview');
      audio.loop = true;
      audio.volume = 0.65;
      audio.onended = () => setIsPreviewingHoldMusic(false);
      audio.onerror = () => setIsPreviewingHoldMusic(false);
      holdPreviewRef.current = audio;
    }
    void holdPreviewRef.current
      .play()
      .then(() => setIsPreviewingHoldMusic(true))
      .catch(() => setIsPreviewingHoldMusic(false));
  };

  const sanitizeEventStreamText = (text?: string): string => {
    if (!text) return '';
    const cleaned = text
      .replace(/\(\s*fonoster\s*\)/gi, '')
      .replace(/\(\s*fonoster\s+/gi, '(')
      .replace(/\bby\s+fonoster\b/gi, '')
      .replace(/\bfonoster_stream_url\b/gi, 'STREAM_URL')
      .replace(/fonoster_/gi, '')
      .replace(/\bfonoster\b/gi, '')
      .replace(/fonoster/gi, '')
      .replace(/\(\s*\)/g, '')
      .replace(/\s+([,.;:!?])/g, '$1')
      .replace(/\s{2,}/g, ' ')
      .trim();
    return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : '';
  };

  const copyTranscript = () => {
    if (!session) return;
    const lines = session.events.map(
      (e) =>
        `[${new Date(e.timestamp).toLocaleTimeString()}] ${sanitizeEventStreamText(e.title)}: ${sanitizeEventStreamText(e.description)}`
    );
    navigator.clipboard.writeText(lines.join('\n'));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleSendCustomCue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customCueText.trim() || !onOperatorAction) return;
    try {
      setIsSendingCue(true);
      await onOperatorAction('custom_cue', customCueText.trim());
      setCustomCueText('');
    } catch (err) {
      console.error(err);
    } finally {
      setIsSendingCue(false);
    }
  };

  const getStatusBadge = (status: CallStatus) => {
    switch (status) {
      case 'ringing':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-amber-500/15 text-amber-400 border border-amber-500/30">
            <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping"></span>
            Ringing Recipient
          </span>
        );
      case 'initiating':
      case 'queued':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-indigo-500/15 text-indigo-400 border border-indigo-500/30">
            <Activity className="w-3.5 h-3.5 animate-spin" />
            Connecting Route...
          </span>
        );
      case 'in-progress':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
            Call Connected
          </span>
        );
      case 'collecting-input':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-indigo-500/15 text-indigo-300 border border-indigo-500/35">
            <Radio className="w-3.5 h-3.5 animate-pulse text-indigo-400" />
            Awaiting Code Keypress
          </span>
        );
      case 'awaiting-operator':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-500/20 text-amber-300 border border-amber-500/45 animate-pulse">
            <PauseCircle className="w-3.5 h-3.5 text-amber-400" />
            Caller On Hold (Your Decision)
          </span>
        );
      case 'completed':
        return session?.codeStatus === 'valid' ? (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
            <CheckCircle2 className="w-3.5 h-3.5" />
            Verified &amp; Completed
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-slate-950 text-slate-400 border border-slate-800">
            <PhoneOff className="w-3.5 h-3.5 text-slate-500" />
            Call Ended
          </span>
        );
      case 'failed':
      case 'busy':
      case 'no-answer':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-rose-500/15 text-rose-400 border border-rose-500/35">
            <AlertTriangle className="w-3.5 h-3.5" />
            {session?.codeStatus === 'max_exceeded'
              ? 'Max Retries Exceeded'
              : status === 'busy'
              ? 'Line Busy'
              : status === 'no-answer'
              ? 'No Answer'
              : 'Failed'}
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-slate-950 text-slate-400 border border-slate-800">
            Standby
          </span>
        );
    }
  };

  const isCallActive = Boolean(
    session &&
      ['queued', 'initiating', 'ringing', 'in-progress', 'collecting-input', 'awaiting-operator'].includes(
        session.status
      )
  );

  const maxDigits = Math.min(16, Math.max(1, session?.numDigits || 16));
  const pendingCode = session?.pendingDigits;
  const captured = session?.capturedDigits || '';
  const displayDigits = pendingCode || captured || session?.lastInvalidDigits || '';

  const isAwaitingOperator = session?.status === 'awaiting-operator';
  const isValidState = session?.codeStatus === 'valid';
  const isInvalidState = session?.codeStatus === 'invalid' && Boolean(session?.attempts);
  const slotCount = displayDigits.length > 0 ? displayDigits.length : maxDigits;
  const hasInputtedCode = Boolean(
    session?.pendingDigits ||
      session?.capturedDigits ||
      session?.lastInvalidDigits ||
      session?.status === 'awaiting-operator'
  );
  const isVoicemailMuted = session?.answeredBy === 'voicemail';
  const speechTranscripts = session?.speechTranscripts || [];

  const carrierXmlLabel =
    session?.carrier === 'plivo'
      ? 'Plivo XML'
      : session?.carrier === 'telnyx'
      ? 'TeXML'
      : session?.carrier === 'signalwire'
      ? 'LAML'
      : session?.carrier === 'fonoster'
      ? 'Voice XML'
      : 'TwiML';

  const carrierGatherPath =
    session?.carrier === 'plivo'
      ? '/api/plivo/gather'
      : session?.carrier === 'telnyx'
      ? '/api/telnyx/gather'
      : session?.carrier === 'signalwire'
      ? '/api/signalwire/gather'
      : session?.carrier === 'fonoster'
      ? '/api/fonoster/gather'
      : '/api/twiml/gather';

  return (
    <div className="flex flex-col h-full bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
      {/* Session Top Bar */}
      <div className="p-4 border-b border-slate-800 bg-slate-900/90 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-indigo-500/15 border border-indigo-500/25 text-indigo-400">
            <Activity className="w-4 h-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold text-white tracking-tight">
                Live Operator Control Console
              </h2>
              {session && (
                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-950 text-slate-400 border border-slate-800">
                  {session.id.slice(0, 14)}...
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400">
              {session
                ? `Target: ${session.to} • Mode: ${
                    session.verificationMode === 'manual'
                      ? 'Manual Operator Authority (You Control)'
                      : 'Auto Match'
                  }`
                : 'Awaiting outbound call launch'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {session?.answeredBy === 'voicemail' && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-orange-500/15 text-orange-300 border border-orange-500/40">
              <Voicemail className="w-3.5 h-3.5 text-orange-400" />
              <span>Voicemail (Prompts Muted)</span>
            </span>
          )}
          {session?.answeredBy === 'human' && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
              <UserCheck className="w-3.5 h-3.5 text-emerald-400" />
              <span>
                {session.humanPickedUpAfterVoicemail
                  ? 'Human Picked Up (After VM)'
                  : 'Human Answered'}
              </span>
            </span>
          )}
          {isCallActive && session?.recordCall !== false && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-mono font-bold bg-rose-500/15 text-rose-400 border border-rose-500/35">
              <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping"></span>
              <span>REC</span>
            </span>
          )}

          {session && getStatusBadge(session.status)}

          {isCallActive && (
            <button
              onClick={onEndCall}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold transition-all cursor-pointer"
              title="Hangup Call"
            >
              <PhoneOff className="w-3.5 h-3.5" />
              <span>End Call</span>
            </button>
          )}

          {session?.isSimulated && isCallActive && (
            <button
              onClick={onOpenSimulator}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 border border-indigo-500/60 text-white text-xs font-semibold transition-all animate-pulse cursor-pointer"
              title="Open Recipient Phone"
            >
              <Smartphone className="w-3.5 h-3.5" />
              <span>Open Phone</span>
            </button>
          )}
        </div>
      </div>

      {!session ? (
        /* Standby state */
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center text-slate-400">
          <div className="w-14 h-14 rounded-2xl bg-slate-950 border border-slate-800 flex items-center justify-center mb-3 text-indigo-400">
            <KeyRound className="w-7 h-7 opacity-90" />
          </div>
          <h3 className="text-sm font-semibold text-white mb-1">
            No Active Code Collection Session
          </h3>
          <p className="text-xs text-slate-400 max-w-sm leading-relaxed mb-6">
            Configure your target, launch the call, and use the live buttons to control whether the code is approved, rejected, or put on hold.
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 max-w-xl text-left w-full">
            <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
              <span className="text-[10px] uppercase font-bold text-indigo-400">Control 1</span>
              <p className="text-xs text-white font-medium mt-1">Manual Authority</p>
              <p className="text-[11px] text-slate-400 mt-0.5">You decide if code is correct</p>
            </div>
            <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
              <span className="text-[10px] uppercase font-bold text-amber-400">Control 2</span>
              <p className="text-xs text-white font-medium mt-1">Hold &amp; Cue Buttons</p>
              <p className="text-[11px] text-slate-400 mt-0.5">Say "Kindly hold" or "Incorrect"</p>
            </div>
            <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
              <span className="text-[10px] uppercase font-bold text-emerald-400">Control 3</span>
              <p className="text-xs text-white font-medium mt-1">Speak Custom Audio</p>
              <p className="text-[11px] text-slate-400 mt-0.5">Type any message to caller</p>
            </div>
          </div>
        </div>
      ) : (
        /* Active session view */
        <div className="flex-1 flex flex-col p-4 gap-4 overflow-y-auto">
          {/* VOICEMAIL / ANSWERING MACHINE ALERT BANNER */}
          {session.answeredBy === 'voicemail' && (
            <div className="p-3.5 rounded-xl bg-orange-950/40 border border-orange-500/40 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5 max-w-2xl">
                <div className="p-2 rounded-lg bg-orange-500/20 text-orange-400 shrink-0">
                  <Voicemail className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-xs font-bold text-orange-300 uppercase tracking-wide">
                    Voicemail / Automated Bot Detected — Greetings &amp; Prompts Muted
                  </h4>
                  <p className="text-xs text-slate-200 mt-0.5 leading-snug">
                    Automated voicemail or call-screener bot{session.amdRawResult ? ` (${session.amdRawResult})` : ''} answered. Spoken messages are muted while voice/DTMF listening &amp; recording remain active from 0:00. If a live human picks up the phone, immediate pickup greeting starts automatically.
                  </p>
                </div>
              </div>

              {isCallActive && (
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => onOperatorAction?.('start_human_greeting')}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer"
                    title="Override and start playing greeting if you hear a live human pick up"
                  >
                    <UserCheck className="w-3.5 h-3.5" />
                    <span>Human Picked Up — Play Greeting</span>
                  </button>

                  <button
                    type="button"
                    onClick={onEndCall}
                    className="px-3 py-1.5 rounded-lg bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer"
                  >
                    <PhoneOff className="w-3.5 h-3.5" />
                    <span>Hang Up Voicemail</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* POST-VOICEMAIL LIVE HUMAN PICKUP BANNER */}
          {session.answeredBy === 'human' && session.humanPickedUpAfterVoicemail && (
            <div className="p-3 rounded-xl bg-emerald-950/35 border border-emerald-500/35 flex items-center gap-2.5 text-xs text-slate-200">
              <UserCheck className="w-4 h-4 text-emerald-400 shrink-0" />
              <span>
                <strong className="text-emerald-400">Live Human Picked Up After Voicemail:</strong> Immediate pickup greeting &amp; code prompt started automatically while continuing full-call recording.
              </span>
            </div>
          )}

          {/* Audio Waveform bar */}
          {isCallActive && (
            <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 flex items-center justify-between">
              <div className="flex items-center gap-2.5 text-xs text-slate-200">
                <Volume2 className="w-4 h-4 text-indigo-400 animate-pulse" />
                <span className="font-medium">
                  {session.status === 'ringing'
                    ? 'Ringing recipient line...'
                    : session.answeredBy === 'voicemail'
                    ? 'Voicemail screening active — bot prompts muted, listening & recording for live human pickup...'
                    : session.status === 'awaiting-operator'
                    ? 'Caller is on hold & listening for voice while awaiting your decision...'
                    : !session.promptsStarted
                    ? 'Listening & recording from 0:00 — verifying live human before speaking greeting...'
                    : 'Live human verified — greeting & prompts active, listening for keypad & speech...'}
                </span>
              </div>

              <div className="flex items-center gap-1 h-5">
                {[
                  'h-1.5',
                  'h-3.5',
                  'h-4',
                  'h-2.5',
                  'h-5',
                  'h-3',
                  'h-4',
                  'h-2',
                  'h-5',
                  'h-3.5',
                  'h-2',
                ].map((heightClass, i) => (
                  <span
                    key={i}
                    className={`w-1 ${heightClass} ${
                      session.answeredBy === 'voicemail' ? 'bg-orange-400' : 'bg-emerald-400'
                    } rounded-full animate-pulse`}
                  ></span>
                ))}
              </div>
            </div>
          )}

          {/* REAL-TIME DIGIT DISPLAY (UP TO 16 DIGITS • # TO SUBMIT) */}
          <div className="bg-slate-950 border border-slate-800 rounded-xl p-5 text-center">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3 text-xs text-slate-400">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold uppercase tracking-wider text-slate-300">
                  Keypad Code Stream ({displayDigits ? `${displayDigits.length} Digits` : `Up to ${maxDigits} Digits • # Submit`})
                </span>
                {displayDigits && session.submittedViaPound && (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/30 font-semibold">
                    # Submitted
                  </span>
                )}
                {session.expectedCode && (
                  <span className="text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 font-semibold flex items-center gap-1">
                    <ShieldCheck className="w-3 h-3" />
                    <span>Reference: [{session.expectedCode}]</span>
                  </span>
                )}
              </div>

              <span className="font-mono tabular-nums text-xs">
                {session.attempts ? (
                  <span className="text-amber-400 font-semibold flex items-center gap-1">
                    <RotateCcw className="w-3 h-3" />
                    <span>Attempt {session.attempts}/{session.maxAttempts || 3}</span>
                  </span>
                ) : isAwaitingOperator ? (
                  <span className="text-amber-400 font-bold animate-pulse">Decision Pending</span>
                ) : (
                  <span className="text-slate-500">Awaiting Input</span>
                )}
              </span>
            </div>

            {/* Digit Boxes (responsive wrapping supports 1 to 16 digits cleanly) */}
            <div className="flex flex-wrap items-center justify-center gap-1.5 sm:gap-2 py-2">
              {Array.from({ length: slotCount }).map((_, i) => {
                const digit = displayDigits[i];
                const isNext = displayDigits.length === i && isCallActive && !isAwaitingOperator;
                const sizeClasses =
                  slotCount > 10
                    ? 'w-9 h-11 sm:w-10 sm:h-12 text-lg sm:text-xl'
                    : slotCount > 6
                    ? 'w-10 h-12 sm:w-11 sm:h-14 text-xl sm:text-2xl'
                    : 'w-12 h-14 sm:w-14 sm:h-16 text-2xl sm:text-3xl';

                return (
                  <div
                    key={i}
                    className={`${sizeClasses} rounded-xl border flex items-center justify-center font-mono tabular-nums font-bold transition-all ${
                      isValidState
                        ? 'bg-emerald-950/50 border-emerald-500 text-emerald-400'
                        : isAwaitingOperator
                        ? 'bg-amber-950/50 border-amber-500 text-amber-300 ring-2 ring-amber-500/25'
                        : isInvalidState && digit
                        ? 'bg-rose-950/50 border-rose-500 text-rose-400'
                        : digit
                        ? 'bg-indigo-950/50 border-indigo-500 text-white'
                        : isNext
                        ? 'bg-slate-900 border-indigo-500 ring-2 ring-indigo-500/30 text-indigo-300 animate-pulse'
                        : 'bg-slate-900/60 border-slate-800 text-slate-600'
                    }`}
                  >
                    {digit || (isNext ? '•' : '—')}
                  </div>
                );
              })}
            </div>

            {/* Result status banner */}
            <div className="mt-3">
              {isValidState ? (
                <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-xs font-bold">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>
                    Code Approved: [{captured || pendingCode}] &bull;{' '}
                    {isCallActive
                      ? 'Call Kept Open (Ready for Another Code or Manual End)'
                      : 'Confirmation Message Spoken'}
                  </span>
                </div>
              ) : isAwaitingOperator ? (
                <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/35 text-xs font-bold animate-pulse">
                  <PauseCircle className="w-4 h-4" />
                  <span>Caller Entered [{pendingCode}] ({pendingCode?.length || 0} digits) &bull; Waiting for your decision below</span>
                </div>
              ) : isInvalidState ? (
                <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-rose-500/15 text-rose-400 border border-rose-500/35 text-xs font-semibold animate-pulse">
                  <AlertTriangle className="w-4 h-4" />
                  <span>
                    Attempt {session.attempts}: Code Marked Incorrect &bull; Retry Voice Prompt Playing
                  </span>
                </div>
              ) : isCallActive ? (
                <span className="text-xs text-slate-400">
                  Recipient is on the call. Waiting for keypad input (up to {maxDigits} digits, or press # to send)...
                </span>
              ) : (
                <span className="text-xs text-slate-500">
                  Call ended. Final: {captured || 'None'}
                </span>
              )}
            </div>
          </div>

          {/* PRIMARY OPERATOR DECISION DECK (Approve / Reject) */}
          {isCallActive && isAwaitingOperator && (
            <div className="p-4 rounded-xl bg-slate-950 border-2 border-amber-500/70 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="w-3 h-3 rounded-full bg-amber-400 animate-ping"></span>
                  <h3 className="text-xs font-bold text-white uppercase tracking-wider">
                    Caller Entered Code: <span className="font-mono tabular-nums text-amber-300 text-sm">[{pendingCode}]</span>
                  </h3>
                </div>
                <span className="text-[11px] font-mono font-semibold px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/35">
                  Caller Waiting on Hold
                </span>
              </div>

              <p className="text-xs text-slate-300 leading-relaxed">
                You have manual authority over this call. Choose whether to accept the code or reject it and ask the caller to try again:
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => onOperatorAction?.('approve')}
                  title="Marks code valid and plays confirmation while keeping the call open so you can request another code or hang up manually."
                  className="py-3 px-4 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs uppercase flex items-center justify-center gap-2 transition-all cursor-pointer active:scale-[0.98]"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Approve (Keep Call Open)</span>
                </button>

                <button
                  type="button"
                  onClick={() => onOperatorAction?.('reject')}
                  className="py-3 px-4 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs uppercase flex items-center justify-center gap-2 transition-all cursor-pointer active:scale-[0.98]"
                >
                  <AlertTriangle className="w-4 h-4" />
                  <span>Reject (Code Incorrect &bull; Retry)</span>
                </button>
              </div>
            </div>
          )}

          {/* REAL-TIME 2-WAY LIVE AUDIO BRIDGE (LISTEN LIVE + SEND MY MICROPHONE) */}
          {canUseTwoWayLiveAudio && (
            <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Headphones
                    className={`w-4 h-4 ${
                      listenLiveActive || liveMicActive ? 'text-emerald-400' : 'text-indigo-400'
                    }`}
                  />
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                    Two-Way Live Audio (Listen &amp; Talk)
                  </h4>
                </div>
                <span className="text-[10px] font-mono text-slate-400">
                  {liveMicActive
                    ? 'Mic Live • Prompts Paused'
                    : listenLiveActive
                    ? 'Listening in Real Time'
                    : 'Real-Time Bridge Ready'}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={handleToggleListenLive}
                  className={`py-2.5 px-3.5 rounded-lg border text-xs font-bold flex items-center justify-center gap-2 transition-all cursor-pointer active:scale-[0.98] ${
                    listenLiveActive
                      ? 'bg-emerald-600/20 hover:bg-emerald-600/30 border-emerald-500/60 text-emerald-300'
                      : 'bg-slate-900 hover:bg-slate-800 border-slate-700 text-slate-200'
                  }`}
                >
                  {listenLiveActive ? (
                    <>
                      <Volume2 className="w-4 h-4 text-emerald-400" />
                      <span>Listening Live (Mute Speakers)</span>
                    </>
                  ) : (
                    <>
                      <VolumeX className="w-4 h-4 text-slate-400" />
                      <span>Listen Live</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => void handleToggleLiveMic()}
                  disabled={isVoicemailMuted}
                  className={`py-2.5 px-3.5 rounded-lg border text-xs font-bold flex items-center justify-center gap-2 transition-all ${
                    isVoicemailMuted
                      ? 'bg-slate-900/40 border-slate-800 text-slate-600 cursor-not-allowed'
                      : liveMicActive
                      ? 'bg-rose-600 hover:bg-rose-500 border-rose-400 text-white cursor-pointer active:scale-[0.98]'
                      : 'bg-indigo-600 hover:bg-indigo-500 border-indigo-400/60 text-white cursor-pointer active:scale-[0.98]'
                  }`}
                  title={
                    isVoicemailMuted
                      ? 'Voicemail detected — mic unlocks when a human picks up'
                      : 'Manually streams your microphone directly into the live call (does not auto-enable Listen Live)'
                  }
                >
                  {liveMicActive ? (
                    <>
                      <MicOff className="w-4 h-4" />
                      <span>Stop Mic (Mute Yourself)</span>
                    </>
                  ) : (
                    <>
                      <Mic className="w-4 h-4" />
                      <span>Talk Live (Send My Mic)</span>
                    </>
                  )}
                </button>
              </div>

              {liveMicActive && (
                <div className="flex items-center gap-2.5 pt-0.5">
                  <span className="inline-flex items-center gap-1.5 text-[10px] font-mono font-bold text-rose-400 uppercase tracking-wider shrink-0">
                    <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping"></span>
                    On Air
                  </span>
                  <div className="flex-1 h-2 bg-slate-900 border border-slate-800 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-emerald-400 transition-[width] duration-75"
                      style={{ width: `${Math.max(4, Math.round(liveMicLevel * 100))}%` }}
                    />
                  </div>
                  <span className="text-[10px] font-mono text-slate-400 tabular-nums shrink-0">
                    {Math.round(liveMicLevel * 100)}%
                  </span>
                </div>
              )}

              {liveAudioError && (
                <p className="text-[11px] text-rose-300 bg-rose-950/40 border border-rose-900/60 rounded-lg px-2.5 py-1.5">
                  {liveAudioError}
                </p>
              )}
            </div>
          )}

          {/* LIVE CALL AUDIO INFLUENCER & CANNED SPEECH TRIGGERS */}
          {isCallActive && (
            <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Volume2 className="w-4 h-4 text-indigo-400" />
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                    Influence Call Audio (Canned Speech Triggers)
                  </h4>
                </div>
                <span className="text-[10px] text-slate-500 font-mono">
                  {liveMicActive ? 'Paused while Mic is Live' : 'Real-time TTS triggers'}
                </span>
              </div>

              {isVoicemailMuted && (
                <div className="p-2.5 rounded-lg bg-orange-950/40 border border-orange-500/40 text-[11px] text-orange-200 flex items-center justify-between gap-2">
                  <span>
                    Spoken prompts are muted so nothing plays into the Voicemail Machine. Controls unlock automatically as soon as a live human picks up.
                  </span>
                </div>
              )}

              {/* Quick Canned Audio Buttons */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <button
                  type="button"
                  disabled={isVoicemailMuted}
                  onClick={() => onOperatorAction?.('hold')}
                  className={`py-2 px-3 rounded-lg border text-xs font-semibold flex items-center justify-center gap-1.5 transition-all ${
                    !isVoicemailMuted
                      ? 'bg-slate-900 hover:bg-slate-800 border-amber-500/40 text-amber-300 cursor-pointer active:scale-[0.98]'
                      : 'bg-slate-900/40 border-slate-800 text-slate-600 cursor-not-allowed'
                  }`}
                  title={
                    isVoicemailMuted
                      ? 'Muted while Voicemail Machine is on the line'
                      : "Speaks 'Kindly hold while your information is being processed.' then fades in soft ambient jazz hold music"
                  }
                >
                  <PauseCircle
                    className={`w-3.5 h-3.5 ${
                      !isVoicemailMuted ? 'text-amber-400' : 'text-slate-600'
                    }`}
                  />
                  <span>{session.holdMusicActive ? 'Replay Hold + Music' : 'Hold + Soft Music'}</span>
                </button>

                <button
                  type="button"
                  disabled={isVoicemailMuted}
                  onClick={() => onOperatorAction?.('incorrect_prompt')}
                  className={`py-2 px-3 rounded-lg border text-xs font-semibold flex items-center justify-center gap-1.5 transition-all ${
                    !isVoicemailMuted
                      ? 'bg-slate-900 hover:bg-slate-800 border-rose-500/40 text-rose-300 cursor-pointer active:scale-[0.98]'
                      : 'bg-slate-900/40 border-slate-800 text-slate-600 cursor-not-allowed'
                  }`}
                  title={
                    isVoicemailMuted
                      ? 'Muted while Voicemail Machine is on the line'
                      : "Speaks 'The code entered is incorrect. Please try again.'"
                  }
                >
                  <AlertTriangle
                    className={`w-3.5 h-3.5 ${!isVoicemailMuted ? 'text-rose-400' : 'text-slate-600'}`}
                  />
                  <span>"Password / Code Incorrect"</span>
                </button>

                <button
                  type="button"
                  disabled={isVoicemailMuted}
                  onClick={() => onOperatorAction?.('custom_cue', session.script)}
                  className={`py-2 px-3 rounded-lg border text-xs font-semibold flex items-center justify-center gap-1.5 transition-all ${
                    !isVoicemailMuted
                      ? 'bg-slate-900 hover:bg-slate-800 border-indigo-500/40 text-indigo-300 cursor-pointer active:scale-[0.98]'
                      : 'bg-slate-900/40 border-slate-800 text-slate-600 cursor-not-allowed'
                  }`}
                  title={
                    isVoicemailMuted
                      ? 'Muted while Voicemail Machine is on the line'
                      : 'Repeats the original code collection prompt'
                  }
                >
                  <RotateCcw
                    className={`w-3.5 h-3.5 ${!isVoicemailMuted ? 'text-indigo-400' : 'text-slate-600'}`}
                  />
                  <span>"Repeat Code Request"</span>
                </button>
              </div>

              {/* Built-In Soft Ambient / Smooth Jazz Waiting Music Status Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-900/80 border border-slate-800">
                <div className="flex items-center gap-2 min-w-0">
                  <Music
                    className={`w-3.5 h-3.5 shrink-0 ${
                      session.holdMusicActive ? 'text-emerald-400 animate-pulse' : 'text-slate-400'
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="text-[11px] font-semibold text-slate-200 truncate">
                      Soft Ambient Jazz Hold Music
                    </div>
                    <div className="text-[10px] text-slate-400 truncate">
                      {session.holdMusicActive
                        ? 'Playing now — stops automatically on any prompt or Talk Live'
                        : 'Plays only after "Kindly hold..." or when Hold is clicked'}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleToggleHoldMusicPreview}
                    className={`px-2.5 py-1 rounded-md border text-[10px] font-semibold transition-colors cursor-pointer ${
                      isPreviewingHoldMusic
                        ? 'bg-indigo-600/25 border-indigo-500/60 text-indigo-200'
                        : 'bg-slate-950 hover:bg-slate-800 border-slate-700 text-slate-300'
                    }`}
                    title="Audition the built-in soft ambient jazz hold track in your browser"
                  >
                    {isPreviewingHoldMusic ? 'Stop Preview' : 'Preview'}
                  </button>
                  {session.holdMusicActive && (
                    <button
                      type="button"
                      onClick={() => onOperatorAction?.('stop_hold_music')}
                      className="px-2.5 py-1 rounded-md bg-rose-600/20 hover:bg-rose-600/30 border border-rose-500/50 text-rose-200 text-[10px] font-semibold flex items-center gap-1 transition-colors cursor-pointer"
                      title="Stop waiting music immediately without speaking a prompt"
                    >
                      <Square className="w-2.5 h-2.5 fill-current" />
                      <span>Stop Music</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Custom Spoken Text Broadcaster ("Say to Caller Now") */}
              <form onSubmit={handleSendCustomCue} className="pt-1">
                <label className="text-[11px] font-semibold text-slate-300 block mb-1">
                  Say Custom Message to Caller Now
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    disabled={isVoicemailMuted}
                    value={customCueText}
                    onChange={(e) => setCustomCueText(e.target.value)}
                    placeholder={
                      isVoicemailMuted
                        ? 'Bot speech muted for Voicemail until a live human picks up...'
                        : "Type anything you want the caller to hear (e.g. 'One moment, checking records')..."
                    }
                    className="flex-1 py-1.5 px-3 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 disabled:opacity-50"
                  />
                  <button
                    type="submit"
                    disabled={!customCueText.trim() || isSendingCue || isVoicemailMuted}
                    className="py-1.5 px-3 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-900 disabled:text-slate-500 disabled:border disabled:border-slate-800 text-white font-bold text-xs flex items-center gap-1.5 shrink-0 transition-all cursor-pointer"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>Speak to Caller</span>
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* LIVE VOICE & TALKS TRANSCRIPT + CALL RECORDING PLAYBACK */}
          {(isCallActive ||
            speechTranscripts.length > 0 ||
            session.capturedSpeech ||
            session.recordingUrl ||
            session.recordingStatus === 'recording') && (
            <div className="bg-slate-950 border border-slate-800 rounded-xl p-3.5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
                <div className="flex items-center gap-2">
                  <Mic className={`w-3.5 h-3.5 ${session.isRecipientSpeaking ? 'text-emerald-400 animate-pulse' : 'text-cyan-400'}`} />
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                    Caller Voice &amp; Talks + HD Audio Recording
                  </h4>
                  {isCallActive && session.isRecipientSpeaking && (
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-[10px] font-mono font-semibold text-emerald-400">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-ping"></span>
                      Speaking...
                    </span>
                  )}
                </div>
                <span className="text-[10px] font-mono tabular-nums text-slate-400">
                  {session.recordingUrl
                    ? `HD Audio Ready${
                        session.recordingDuration ? ` (${session.recordingDuration}s)` : ''
                      }${
                        formatAudioBytes(session.recordingSizeBytes)
                          ? ` • ${formatAudioBytes(session.recordingSizeBytes)}`
                          : ''
                      }`
                    : isCallActive
                    ? 'Listening & Recording Line...'
                    : session.recordingStatus === 'recording'
                    ? 'Finalizing HD Audio...'
                    : `${speechTranscripts.length} utterance${speechTranscripts.length === 1 ? '' : 's'}`}
                </span>
              </div>

              {/* Spoken Voice Transcripts */}
              {speechTranscripts.length > 0 ? (
                <div ref={speechContainerRef} className="space-y-1.5 max-h-36 overflow-y-auto pr-1">
                  {speechTranscripts.map((item) => (
                    <div
                      key={item.id}
                      className={`p-2 rounded-lg text-xs flex items-start justify-between gap-2 transition-colors ${
                        item.isPartial
                          ? 'bg-cyan-950/50 border border-cyan-500/45'
                          : 'bg-cyan-950/25 border border-cyan-500/25'
                      }`}
                    >
                      <div className="text-slate-200 flex items-start gap-1.5 flex-wrap">
                        {item.isPartial && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 text-[9px] font-mono font-bold text-emerald-400 uppercase tracking-wider shrink-0 mt-0.5">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-ping"></span>
                            Live
                          </span>
                        )}
                        <span className="font-semibold text-cyan-300">Caller:</span>
                        <span>
                          "{item.text}
                          {item.isPartial ? '...' : ''}"
                        </span>
                      </div>
                      <span className="text-[10px] font-mono tabular-nums text-slate-500 shrink-0">
                        {new Date(item.timestamp).toLocaleTimeString()}
                      </span>
                    </div>
                  ))}
                  {isCallActive &&
                    session.isRecipientSpeaking &&
                    !speechTranscripts.some((t) => t.isPartial) && (
                      <div className="p-2 rounded-lg bg-emerald-950/30 border border-emerald-500/30 text-xs text-emerald-400 flex items-center gap-2">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-ping"></span>
                        <span className="italic">Recipient is speaking...</span>
                      </div>
                    )}
                </div>
              ) : session.capturedSpeech ? (
                <div className="p-2 rounded-lg bg-cyan-950/25 border border-cyan-500/25 text-xs text-slate-200">
                  <span className="font-semibold text-cyan-300 mr-1.5">Caller:</span>
                  <span>"{session.capturedSpeech}"</span>
                </div>
              ) : isCallActive ? (
                <p className={`text-xs italic ${session.isRecipientSpeaking ? 'text-emerald-400 flex items-center gap-2' : 'text-slate-500'}`}>
                  {session.isRecipientSpeaking ? (
                    <>
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-ping"></span>
                      <span>Recipient is speaking...</span>
                    </>
                  ) : (
                    'Listening for spoken words from recipient... Any speech or talks will appear here live.'
                  )}
                </p>
              ) : null}

              {/* Playable Call Recording Bar */}
              {session.recordingUrl ? (
                <div className="pt-1.5 border-t border-slate-800 space-y-2">
                  <CompactAudioPlayer
                    src={session.recordingUrl}
                    durationHint={session.recordingDuration || session.duration}
                    sizeBytes={session.recordingSizeBytes}
                  />
                  {onDeleteRecording && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <span className="text-slate-400">
                        Kept for reference. Delete only the audio file to free server space.
                      </span>
                      {confirmDeleteRec ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isDeletingRec}
                            onClick={async () => {
                              setIsDeletingRec(true);
                              setDeleteRecNotice(null);
                              try {
                                const res = await onDeleteRecording(session.id);
                                if (res.success) {
                                  setConfirmDeleteRec(false);
                                  const freed = formatAudioBytes(res.freedBytes);
                                  setDeleteRecNotice(
                                    freed
                                      ? `Recording deleted · freed ${freed}. Call transcript & digits kept.`
                                      : 'Recording deleted. Call transcript & digits kept.'
                                  );
                                } else {
                                  setDeleteRecNotice(res.error || 'Could not delete recording.');
                                }
                              } finally {
                                setIsDeletingRec(false);
                              }
                            }}
                            className="px-2.5 py-1 rounded-md bg-rose-600 hover:bg-rose-500 text-white font-semibold disabled:opacity-50 cursor-pointer"
                          >
                            {isDeletingRec ? 'Deleting...' : 'Confirm Delete'}
                          </button>
                          <button
                            type="button"
                            disabled={isDeletingRec}
                            onClick={() => setConfirmDeleteRec(false)}
                            className="px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteRec(true)}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-rose-950/40 hover:bg-rose-600 text-rose-300 hover:text-white border border-rose-500/35 font-semibold transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Delete Recording</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ) : deleteRecNotice ? (
                <div className="pt-1.5 border-t border-slate-800 text-[11px] text-emerald-300">
                  {deleteRecNotice}
                </div>
              ) : !isCallActive && session.recordingStatus === 'recording' ? (
                <div className="pt-1.5 border-t border-slate-800 flex items-center gap-2 text-[11px] font-mono text-amber-400">
                  <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping"></span>
                  <span>Grabbing &amp; optimizing HD call recording...</span>
                </div>
              ) : null}
            </div>
          )}

          {/* Event Stream Log */}
          <div className="flex-1 flex flex-col bg-slate-950 border border-slate-800 rounded-xl p-4 min-h-[180px]">
            <div className="flex items-center justify-between mb-2.5 pb-2 border-b border-slate-800">
              <div className="flex items-center gap-2">
                <Clock className="w-3.5 h-3.5 text-indigo-400" />
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                  Live Event Stream
                </h4>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={copyTranscript}
                  className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-white transition-colors cursor-pointer"
                >
                  {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  <span>{copied ? 'Copied' : 'Copy'}</span>
                </button>
                <button
                  onClick={() => setShowTwimlModal(true)}
                  className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-white transition-colors cursor-pointer"
                >
                  <FileCode className="w-3 h-3 text-indigo-400" />
                  <span>{carrierXmlLabel}</span>
                </button>
              </div>
            </div>

            <div ref={eventsContainerRef} className="flex-1 space-y-1.5 overflow-y-auto pr-1 max-h-[220px]">
              {session.events.length === 0 ? (
                <p className="text-xs text-slate-500 italic py-2 text-center">Connecting...</p>
              ) : (
                session.events.map((evt) => (
                  <div
                    key={evt.id}
                    className={`p-2 rounded-lg border text-xs flex items-center justify-between ${
                      evt.type === 'error'
                        ? 'bg-rose-950/50 border-rose-900/60 text-rose-300'
                        : evt.type === 'amd' && evt.title.includes('Voicemail')
                        ? 'bg-orange-950/40 border-orange-500/40 text-orange-300'
                        : evt.type === 'speech'
                        ? 'bg-cyan-950/35 border-cyan-500/30 text-cyan-200'
                        : evt.type === 'recording'
                        ? 'bg-indigo-950/35 border-indigo-500/30 text-indigo-300'
                        : evt.title.includes('Approved') || (evt.type === 'dtmf' && evt.title.includes('Valid'))
                        ? 'bg-emerald-950/40 border-emerald-500/35 text-emerald-300'
                        : evt.title.includes('Hold') || evt.title.includes('Awaiting')
                        ? 'bg-amber-950/40 border-amber-500/35 text-amber-300'
                        : 'bg-slate-900/80 border-slate-800 text-slate-200'
                    }`}
                  >
                    <div className="min-w-0 pr-2">
                      <div>
                        <span className="font-semibold text-white mr-2">[{evt.type.toUpperCase()}]</span>
                        <span>{sanitizeEventStreamText(evt.title)}</span>
                      </div>
                      {(evt.type === 'error' || Boolean(evt.data?.endpoint)) && evt.description && (
                        <p
                          className={`text-[11px] mt-1 leading-snug break-words ${
                            evt.type === 'error' ? 'text-rose-200/85' : 'text-slate-400 font-mono'
                          }`}
                        >
                          {sanitizeEventStreamText(evt.description)}
                        </p>
                      )}
                    </div>
                    <span className="text-[10px] text-slate-500 font-mono tabular-nums shrink-0">
                      {new Date(evt.timestamp).toLocaleTimeString()}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Carrier Voice XML Modal */}
      {showTwimlModal && session && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/85 backdrop-blur-md">
          <div className="bg-slate-900 border border-slate-700 rounded-xl max-w-lg w-full p-4">
            <div className="flex items-center justify-between mb-2 pb-2 border-b border-slate-800">
              <h3 className="text-xs font-bold text-white uppercase">
                Generated {carrierXmlLabel} ({(session.carrier || 'twilio').toUpperCase()})
              </h3>
              <button
                onClick={() => setShowTwimlModal(false)}
                className="text-xs px-2.5 py-1 bg-slate-950 hover:bg-slate-800 text-slate-200 border border-slate-800 rounded cursor-pointer"
              >
                Close
              </button>
            </div>
            <pre className="p-3 rounded-lg bg-slate-950 border border-slate-800 text-[11px] font-mono text-indigo-300 overflow-x-auto leading-relaxed">
              {session.carrier === 'plivo'
                ? `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <!-- t=0s: Record & silently listen for voice/DTMF (NEVER speak to Voicemail) -->
  <Record recordSession="true" redirect="false" maxLength="3600" fileFormat="wav"/>
  <GetInput action="/api/plivo/amd-gate?callId=${session.id}" method="POST" inputType="dtmf speech" numDigits="${maxDigits}" finishOnKey="#" executionTimeout="2" speechEndTimeout="auto">
    <Wait length="2"/>
  </GetInput>

  <!-- ONLY once Live Human confirmed (direct or picks up after Voicemail): -->
  <Speak>${session.introGreeting.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</Speak>
  <GetInput action="${carrierGatherPath}?callId=${session.id}" method="POST" inputType="dtmf speech" numDigits="${maxDigits}" finishOnKey="#" executionTimeout="25" digitEndTimeout="8" speechEndTimeout="auto">
    <Speak>${session.script.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</Speak>
  </GetInput>
</Response>`
                : `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <!-- t=0s: Record & silently listen for voice/DTMF (NEVER speak to Voicemail) -->
  <Gather input="dtmf speech" numDigits="${maxDigits}" finishOnKey="#" action="/api/twiml/amd-gate?callId=${session.id}" method="POST" timeout="2" speechTimeout="auto">
    <Pause length="2"/>
  </Gather>

  <!-- ONLY once Live Human confirmed (direct or picks up after Voicemail): -->
  <Say voice="${session.voice}">${session.introGreeting.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</Say>
  <Gather input="dtmf speech" numDigits="${maxDigits}" finishOnKey="#" action="${carrierGatherPath}?callId=${session.id}" method="POST" timeout="25" speechTimeout="auto">
    <Say voice="${session.voice}">${session.script.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</Say>
  </Gather>
</Response>`}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
