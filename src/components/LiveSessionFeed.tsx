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
      | 'incorrect_prompt'
      | 'custom_cue'
      | 'start_human_greeting',
    customMessage?: string
  ) => Promise<any>;
}

export const LiveSessionFeed: React.FC<LiveSessionFeedProps> = ({
  session,
  onEndCall,
  onOpenSimulator,
  onOperatorAction,
}) => {
  const [copied, setCopied] = useState(false);
  const [showTwimlModal, setShowTwimlModal] = useState(false);
  const [customCueText, setCustomCueText] = useState('');
  const [isSendingCue, setIsSendingCue] = useState(false);
  const eventsEndRef = useRef<HTMLDivElement>(null);
  const speechEndRef = useRef<HTMLDivElement>(null);

  // Pre-register already-completed sessions on mount/load so historical records don't fire confetti
  useEffect(() => {
    if (
      session?.id &&
      (session.status === 'completed' || session.codeStatus === 'valid')
    ) {
      celebratedSessions.add(session.id);
    }
  }, [session?.id]);

  // Trigger celebration confetti once when multi-digit code transitions to valid
  useEffect(() => {
    if (!session?.id) return;
    if (session.codeStatus === 'valid' && !celebratedSessions.has(session.id)) {
      celebratedSessions.add(session.id);
      try {
        confetti({
          particleCount: 45,
          spread: 60,
          origin: { y: 0.6 },
          colors: ['#EA6A20', '#2BD999', '#F4D35E', '#7CC5D6'],
        });
      } catch (e) {
        // Fallback
      }
    }
  }, [session?.id, session?.codeStatus]);

  useEffect(() => {
    eventsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [session?.events]);

  useEffect(() => {
    speechEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [session?.speechTranscripts, session?.capturedSpeech]);

  const copyTranscript = () => {
    if (!session) return;
    const lines = session.events.map(
      (e) => `[${new Date(e.timestamp).toLocaleTimeString()}] ${e.title}: ${e.description}`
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
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-lemon/15 text-lemon border border-lemon/40">
            <span className="w-2 h-2 rounded-full bg-lemon animate-ping"></span>
            Ringing Recipient
          </span>
        );
      case 'initiating':
      case 'queued':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-petrol/40 text-petrol-mist border border-petrol-bright/50">
            <Activity className="w-3.5 h-3.5 animate-spin" />
            Connecting Route...
          </span>
        );
      case 'in-progress':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-aurora/15 text-aurora border border-aurora/40">
            <span className="w-2 h-2 rounded-full bg-aurora animate-pulse"></span>
            Call Connected
          </span>
        );
      case 'collecting-input':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-petrol/45 text-custard border border-petrol-bright/55">
            <Radio className="w-3.5 h-3.5 animate-pulse text-signal-orange-soft" />
            Awaiting Code Keypress
          </span>
        );
      case 'awaiting-operator':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-lemon/20 text-lemon border border-lemon/50 animate-pulse">
            <PauseCircle className="w-3.5 h-3.5 text-lemon" />
            Caller On Hold (Your Decision)
          </span>
        );
      case 'completed':
        return session?.codeStatus === 'valid' ? (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-aurora/15 text-aurora border border-aurora/35">
            <CheckCircle2 className="w-3.5 h-3.5" />
            Verified &amp; Completed
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-tuxedo text-muted-mist border border-teal-line">
            <PhoneOff className="w-3.5 h-3.5 text-subtle-teal" />
            Call Ended
          </span>
        );
      case 'failed':
      case 'busy':
      case 'no-answer':
        return (
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-bordeaux/25 text-bordeaux-light border border-bordeaux-light/45">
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
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-tuxedo text-muted-mist border border-teal-line">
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
    <div className="flex flex-col h-full bg-deep-teal-card border border-teal-line rounded-xl overflow-hidden">
      {/* Session Top Bar */}
      <div className="p-4 border-b border-teal-line bg-deep-teal/85 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-petrol/45 border border-petrol-bright/50 text-signal-orange-soft">
            <Activity className="w-4 h-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold text-ice-white tracking-tight">
                Live Operator Control Console
              </h2>
              {session && (
                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-tuxedo text-custard/80 border border-teal-line">
                  {session.id.slice(0, 14)}...
                </span>
              )}
            </div>
            <p className="text-xs text-muted-mist">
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
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-signal-orange/20 text-signal-orange-soft border border-signal-orange/50">
              <Voicemail className="w-3.5 h-3.5 text-signal-orange-soft" />
              <span>Voicemail (Prompts Muted)</span>
            </span>
          )}
          {session?.answeredBy === 'human' && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-aurora/15 text-aurora border border-aurora/35">
              <UserCheck className="w-3.5 h-3.5 text-aurora" />
              <span>
                {session.humanPickedUpAfterVoicemail
                  ? 'Human Picked Up (After VM)'
                  : 'Human Answered'}
              </span>
            </span>
          )}
          {isCallActive && session?.recordCall !== false && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-mono font-bold bg-bordeaux/30 text-bordeaux-light border border-bordeaux-light/45">
              <span className="w-2 h-2 rounded-full bg-bordeaux-light animate-ping"></span>
              <span>REC</span>
            </span>
          )}

          {session && getStatusBadge(session.status)}

          {isCallActive && (
            <button
              onClick={onEndCall}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-bordeaux hover:bg-bordeaux-hover text-ice-white text-xs font-semibold transition-all cursor-pointer"
              title="Hangup Call"
            >
              <PhoneOff className="w-3.5 h-3.5" />
              <span>End Call</span>
            </button>
          )}

          {session?.isSimulated && isCallActive && (
            <button
              onClick={onOpenSimulator}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-petrol hover:bg-petrol-bright border border-petrol-bright/60 text-ice-white text-xs font-semibold transition-all animate-pulse cursor-pointer"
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
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center text-muted-mist">
          <div className="w-14 h-14 rounded-2xl bg-tuxedo border border-teal-line flex items-center justify-center mb-3 text-signal-orange-soft">
            <KeyRound className="w-7 h-7 opacity-90" />
          </div>
          <h3 className="text-sm font-semibold text-ice-white mb-1">
            No Active Code Collection Session
          </h3>
          <p className="text-xs text-muted-mist max-w-sm leading-relaxed mb-6">
            Configure your target, launch the call, and use the live buttons to control whether the code is approved, rejected, or put on hold.
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 max-w-xl text-left w-full">
            <div className="p-3 rounded-xl bg-tuxedo border border-teal-line">
              <span className="text-[10px] uppercase font-bold text-signal-orange-soft">Control 1</span>
              <p className="text-xs text-ice-white font-medium mt-1">Manual Authority</p>
              <p className="text-[11px] text-muted-mist mt-0.5">You decide if code is correct</p>
            </div>
            <div className="p-3 rounded-xl bg-tuxedo border border-teal-line">
              <span className="text-[10px] uppercase font-bold text-lemon">Control 2</span>
              <p className="text-xs text-ice-white font-medium mt-1">Hold &amp; Cue Buttons</p>
              <p className="text-[11px] text-muted-mist mt-0.5">Say "Kindly hold" or "Incorrect"</p>
            </div>
            <div className="p-3 rounded-xl bg-tuxedo border border-teal-line">
              <span className="text-[10px] uppercase font-bold text-aurora">Control 3</span>
              <p className="text-xs text-ice-white font-medium mt-1">Speak Custom Audio</p>
              <p className="text-[11px] text-muted-mist mt-0.5">Type any message to caller</p>
            </div>
          </div>
        </div>
      ) : (
        /* Active session view */
        <div className="flex-1 flex flex-col p-4 gap-4 overflow-y-auto">
          {/* VOICEMAIL / ANSWERING MACHINE ALERT BANNER */}
          {session.answeredBy === 'voicemail' && (
            <div className="p-3.5 rounded-xl bg-signal-orange/12 border border-signal-orange/45 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5 max-w-2xl">
                <div className="p-2 rounded-lg bg-signal-orange/20 text-signal-orange-soft shrink-0">
                  <Voicemail className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-xs font-bold text-custard uppercase tracking-wide">
                    Voicemail Machine Detected — Bot Greetings &amp; Prompts Muted
                  </h4>
                  <p className="text-xs text-cream/85 mt-0.5 leading-snug">
                    Automated voicemail{session.amdRawResult ? ` (${session.amdRawResult})` : ''} answered. Spoken messages will NEVER play to the machine, while voice/DTMF listening &amp; recording remain active from 0:00. If a live human picks up the phone, immediate pickup greeting starts automatically.
                  </p>
                </div>
              </div>

              {isCallActive && (
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => onOperatorAction?.('start_human_greeting')}
                    className="px-3 py-1.5 rounded-lg bg-aurora hover:bg-aurora/90 text-tuxedo text-xs font-extrabold flex items-center gap-1.5 transition-all cursor-pointer"
                    title="Override and start playing greeting if you hear a live human pick up"
                  >
                    <UserCheck className="w-3.5 h-3.5" />
                    <span>Human Picked Up — Play Greeting</span>
                  </button>

                  <button
                    type="button"
                    onClick={onEndCall}
                    className="px-3 py-1.5 rounded-lg bg-signal-orange hover:bg-signal-orange-hover text-tuxedo text-xs font-extrabold flex items-center gap-1.5 transition-all cursor-pointer"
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
            <div className="p-3 rounded-xl bg-aurora/10 border border-aurora/35 flex items-center gap-2.5 text-xs text-cream">
              <UserCheck className="w-4 h-4 text-aurora shrink-0" />
              <span>
                <strong className="text-aurora">Live Human Picked Up After Voicemail:</strong> Immediate pickup greeting &amp; code prompt started automatically while continuing full-call recording.
              </span>
            </div>
          )}

          {/* Audio Waveform bar */}
          {isCallActive && (
            <div className="bg-tuxedo border border-teal-line rounded-xl p-3 flex items-center justify-between">
              <div className="flex items-center gap-2.5 text-xs text-cream">
                <Volume2 className="w-4 h-4 text-petrol-mist animate-pulse" />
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
                      session.answeredBy === 'voicemail' ? 'bg-signal-orange/80' : 'bg-aurora'
                    } rounded-full animate-pulse`}
                  ></span>
                ))}
              </div>
            </div>
          )}

          {/* REAL-TIME DIGIT DISPLAY (UP TO 16 DIGITS • # TO SUBMIT) */}
          <div className="bg-tuxedo border border-teal-line rounded-xl p-5 text-center">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3 text-xs text-muted-mist">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold uppercase tracking-wider text-custard">
                  Keypad Code Stream ({displayDigits ? `${displayDigits.length} Digits` : `Up to ${maxDigits} Digits • # Submit`})
                </span>
                {displayDigits && session.submittedViaPound && (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-signal-orange/15 text-signal-orange-soft border border-signal-orange/35 font-semibold">
                    # Submitted
                  </span>
                )}
                {session.expectedCode && (
                  <span className="text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-aurora/10 text-aurora border border-aurora/30 font-semibold flex items-center gap-1">
                    <ShieldCheck className="w-3 h-3" />
                    <span>Reference: [{session.expectedCode}]</span>
                  </span>
                )}
              </div>

              <span className="font-mono tabular-nums text-xs">
                {session.attempts ? (
                  <span className="text-lemon font-semibold flex items-center gap-1">
                    <RotateCcw className="w-3 h-3" />
                    <span>Attempt {session.attempts}/{session.maxAttempts || 3}</span>
                  </span>
                ) : isAwaitingOperator ? (
                  <span className="text-lemon font-bold animate-pulse">Decision Pending</span>
                ) : (
                  <span className="text-subtle-teal">Awaiting Input</span>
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
                        ? 'bg-deep-teal border-aurora text-aurora'
                        : isAwaitingOperator
                        ? 'bg-deep-teal border-lemon text-lemon ring-2 ring-lemon/30'
                        : isInvalidState && digit
                        ? 'bg-deep-teal border-bordeaux-light text-bordeaux-light'
                        : digit
                        ? 'bg-deep-teal border-signal-orange text-ice-white'
                        : isNext
                        ? 'bg-deep-teal/70 border-petrol-bright ring-2 ring-petrol-bright/35 text-petrol-mist animate-pulse'
                        : 'bg-deep-teal/30 border-teal-line text-subtle-teal'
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
                <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-aurora/15 text-aurora border border-aurora/35 text-xs font-bold">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Code Approved: [{captured || pendingCode}] &bull; Confirmation Message Spoken</span>
                </div>
              ) : isAwaitingOperator ? (
                <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-lemon/15 text-lemon border border-lemon/40 text-xs font-bold animate-pulse">
                  <PauseCircle className="w-4 h-4" />
                  <span>Caller Entered [{pendingCode}] ({pendingCode?.length || 0} digits) &bull; Waiting for your decision below</span>
                </div>
              ) : isInvalidState ? (
                <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-bordeaux/25 text-bordeaux-light border border-bordeaux-light/40 text-xs font-semibold animate-pulse">
                  <AlertTriangle className="w-4 h-4" />
                  <span>
                    Attempt {session.attempts}: Code Marked Incorrect &bull; Retry Voice Prompt Playing
                  </span>
                </div>
              ) : isCallActive ? (
                <span className="text-xs text-muted-mist">
                  Recipient is on the call. Waiting for keypad input (up to {maxDigits} digits, or press # to send)...
                </span>
              ) : (
                <span className="text-xs text-subtle-teal">
                  Call ended. Final: {captured || 'None'}
                </span>
              )}
            </div>
          </div>

          {/* PRIMARY OPERATOR DECISION DECK (Approve / Reject) */}
          {isCallActive && isAwaitingOperator && (
            <div className="p-4 rounded-xl bg-tuxedo border-2 border-lemon space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="w-3 h-3 rounded-full bg-lemon animate-ping"></span>
                  <h3 className="text-xs font-bold text-ice-white uppercase tracking-wider">
                    Caller Entered Code: <span className="font-mono tabular-nums text-lemon text-sm">[{pendingCode}]</span>
                  </h3>
                </div>
                <span className="text-[11px] font-mono font-semibold px-2 py-0.5 rounded bg-lemon/20 text-lemon border border-lemon/40">
                  Caller Waiting on Hold
                </span>
              </div>

              <p className="text-xs text-cream leading-relaxed">
                You have manual authority over this call. Choose whether to accept the code or reject it and ask the caller to try again:
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => onOperatorAction?.('approve')}
                  className="py-3 px-4 rounded-lg bg-aurora hover:bg-aurora/90 text-tuxedo font-extrabold text-xs uppercase flex items-center justify-center gap-2 transition-all cursor-pointer active:scale-[0.98]"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Approve (Code Correct)</span>
                </button>

                <button
                  type="button"
                  onClick={() => onOperatorAction?.('reject')}
                  className="py-3 px-4 rounded-lg bg-bordeaux hover:bg-bordeaux-hover text-ice-white font-extrabold text-xs uppercase flex items-center justify-center gap-2 transition-all cursor-pointer active:scale-[0.98]"
                >
                  <AlertTriangle className="w-4 h-4" />
                  <span>Reject (Code Incorrect &bull; Retry)</span>
                </button>
              </div>
            </div>
          )}

          {/* LIVE CALL AUDIO INFLUENCER & CANNED SPEECH TRIGGERS */}
          {isCallActive && (
            <div className="p-4 rounded-xl bg-tuxedo border border-teal-line space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Volume2 className="w-4 h-4 text-signal-orange-soft" />
                  <h4 className="text-xs font-bold uppercase tracking-wider text-custard">
                    Influence Call Audio (Canned Speech Triggers)
                  </h4>
                </div>
                <span className="text-[10px] text-subtle-teal font-mono">Real-time TTS triggers</span>
              </div>

              {isVoicemailMuted && (
                <div className="p-2.5 rounded-lg bg-signal-orange/12 border border-signal-orange/40 text-[11px] text-custard flex items-center justify-between gap-2">
                  <span>
                    Spoken prompts are muted so nothing plays into the Voicemail Machine. Controls unlock automatically as soon as a live human picks up.
                  </span>
                </div>
              )}

              {/* Quick Canned Audio Buttons */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <button
                  type="button"
                  disabled={!hasInputtedCode || isVoicemailMuted}
                  onClick={() => onOperatorAction?.('hold')}
                  className={`py-2 px-3 rounded-lg border text-xs font-semibold flex items-center justify-center gap-1.5 transition-all ${
                    hasInputtedCode && !isVoicemailMuted
                      ? 'bg-deep-teal hover:bg-deep-teal-hover border-lemon/45 text-lemon cursor-pointer active:scale-[0.98]'
                      : 'bg-deep-teal/35 border-teal-line text-subtle-teal cursor-not-allowed'
                  }`}
                  title={
                    isVoicemailMuted
                      ? 'Muted while Voicemail Machine is on the line'
                      : hasInputtedCode
                      ? "Speaks 'Kindly hold while your information is being processed.'"
                      : 'Only plays AFTER keypad code is inputted by caller'
                  }
                >
                  <PauseCircle
                    className={`w-3.5 h-3.5 ${
                      hasInputtedCode && !isVoicemailMuted ? 'text-lemon' : 'text-subtle-teal'
                    }`}
                  />
                  <span>{hasInputtedCode ? '"Kindly Hold / Please Wait"' : 'Hold (After Code Input)'}</span>
                </button>

                <button
                  type="button"
                  disabled={isVoicemailMuted}
                  onClick={() => onOperatorAction?.('incorrect_prompt')}
                  className={`py-2 px-3 rounded-lg border text-xs font-semibold flex items-center justify-center gap-1.5 transition-all ${
                    !isVoicemailMuted
                      ? 'bg-deep-teal hover:bg-deep-teal-hover border-bordeaux-light/45 text-bordeaux-light cursor-pointer active:scale-[0.98]'
                      : 'bg-deep-teal/35 border-teal-line text-subtle-teal cursor-not-allowed'
                  }`}
                  title={
                    isVoicemailMuted
                      ? 'Muted while Voicemail Machine is on the line'
                      : "Speaks 'The code entered is incorrect. Please try again.'"
                  }
                >
                  <AlertTriangle
                    className={`w-3.5 h-3.5 ${!isVoicemailMuted ? 'text-bordeaux-light' : 'text-subtle-teal'}`}
                  />
                  <span>"Password / Code Incorrect"</span>
                </button>

                <button
                  type="button"
                  disabled={isVoicemailMuted}
                  onClick={() => onOperatorAction?.('custom_cue', session.script)}
                  className={`py-2 px-3 rounded-lg border text-xs font-semibold flex items-center justify-center gap-1.5 transition-all ${
                    !isVoicemailMuted
                      ? 'bg-deep-teal hover:bg-deep-teal-hover border-petrol-bright/55 text-petrol-mist cursor-pointer active:scale-[0.98]'
                      : 'bg-deep-teal/35 border-teal-line text-subtle-teal cursor-not-allowed'
                  }`}
                  title={
                    isVoicemailMuted
                      ? 'Muted while Voicemail Machine is on the line'
                      : 'Repeats the original code collection prompt'
                  }
                >
                  <RotateCcw
                    className={`w-3.5 h-3.5 ${!isVoicemailMuted ? 'text-petrol-mist' : 'text-subtle-teal'}`}
                  />
                  <span>"Repeat Code Request"</span>
                </button>
              </div>

              {/* Custom Spoken Text Broadcaster ("Say to Caller Now") */}
              <form onSubmit={handleSendCustomCue} className="pt-1">
                <label className="text-[11px] font-semibold text-custard block mb-1">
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
                    className="flex-1 py-1.5 px-3 bg-deep-teal border border-teal-line-strong rounded-lg text-xs text-ice-white placeholder-subtle-teal focus:outline-none focus:border-signal-orange disabled:opacity-50"
                  />
                  <button
                    type="submit"
                    disabled={!customCueText.trim() || isSendingCue || isVoicemailMuted}
                    className="py-1.5 px-3 rounded-lg bg-signal-orange hover:bg-signal-orange-hover disabled:bg-deep-teal disabled:text-subtle-teal disabled:border disabled:border-teal-line text-tuxedo font-bold text-xs flex items-center gap-1.5 shrink-0 transition-all cursor-pointer"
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
            <div className="bg-tuxedo border border-teal-line rounded-xl p-3.5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-teal-line">
                <div className="flex items-center gap-2">
                  <Mic className={`w-3.5 h-3.5 ${session.isRecipientSpeaking ? 'text-aurora animate-pulse' : 'text-petrol-mist'}`} />
                  <h4 className="text-xs font-bold uppercase tracking-wider text-custard">
                    Caller Voice &amp; Talks + HD Audio Recording
                  </h4>
                  {isCallActive && session.isRecipientSpeaking && (
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-aurora/15 border border-aurora/35 text-[10px] font-mono font-semibold text-aurora">
                      <span className="w-1.5 h-1.5 rounded-full bg-aurora animate-ping"></span>
                      Speaking...
                    </span>
                  )}
                </div>
                <span className="text-[10px] font-mono tabular-nums text-muted-mist">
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
                <div className="space-y-1.5 max-h-36 overflow-y-auto pr-1">
                  {speechTranscripts.map((item) => (
                    <div
                      key={item.id}
                      className={`p-2 rounded-lg text-xs flex items-start justify-between gap-2 transition-colors ${
                        item.isPartial
                          ? 'bg-petrol/45 border border-petrol-bright/70'
                          : 'bg-petrol/25 border border-petrol-bright/40'
                      }`}
                    >
                      <div className="text-cream flex items-start gap-1.5 flex-wrap">
                        {item.isPartial && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-aurora/15 text-[9px] font-mono font-bold text-aurora uppercase tracking-wider shrink-0 mt-0.5">
                            <span className="w-1.5 h-1.5 rounded-full bg-aurora animate-ping"></span>
                            Live
                          </span>
                        )}
                        <span className="font-semibold text-petrol-mist">Caller:</span>
                        <span>
                          "{item.text}
                          {item.isPartial ? '...' : ''}"
                        </span>
                      </div>
                      <span className="text-[10px] font-mono tabular-nums text-subtle-teal shrink-0">
                        {new Date(item.timestamp).toLocaleTimeString()}
                      </span>
                    </div>
                  ))}
                  {isCallActive &&
                    session.isRecipientSpeaking &&
                    !speechTranscripts.some((t) => t.isPartial) && (
                      <div className="p-2 rounded-lg bg-aurora/10 border border-aurora/35 text-xs text-aurora flex items-center gap-2">
                        <span className="w-1.5 h-1.5 rounded-full bg-aurora animate-ping"></span>
                        <span className="italic">Recipient is speaking...</span>
                      </div>
                    )}
                  <div ref={speechEndRef} />
                </div>
              ) : session.capturedSpeech ? (
                <div className="p-2 rounded-lg bg-petrol/25 border border-petrol-bright/40 text-xs text-cream">
                  <span className="font-semibold text-petrol-mist mr-1.5">Caller:</span>
                  <span>"{session.capturedSpeech}"</span>
                </div>
              ) : isCallActive ? (
                <p className={`text-xs italic ${session.isRecipientSpeaking ? 'text-aurora flex items-center gap-2' : 'text-subtle-teal'}`}>
                  {session.isRecipientSpeaking ? (
                    <>
                      <span className="w-1.5 h-1.5 rounded-full bg-aurora animate-ping"></span>
                      <span>Recipient is speaking...</span>
                    </>
                  ) : (
                    'Listening for spoken words from recipient... Any speech or talks will appear here live.'
                  )}
                </p>
              ) : null}

              {/* Playable Call Recording Bar */}
              {session.recordingUrl ? (
                <div className="pt-1.5 border-t border-teal-line">
                  <CompactAudioPlayer
                    src={session.recordingUrl}
                    durationHint={session.recordingDuration || session.duration}
                    sizeBytes={session.recordingSizeBytes}
                  />
                </div>
              ) : !isCallActive && session.recordingStatus === 'recording' ? (
                <div className="pt-1.5 border-t border-teal-line flex items-center gap-2 text-[11px] font-mono text-lemon">
                  <span className="w-2 h-2 rounded-full bg-lemon animate-ping"></span>
                  <span>Grabbing &amp; optimizing HD call recording...</span>
                </div>
              ) : null}
            </div>
          )}

          {/* Event Stream Log */}
          <div className="flex-1 flex flex-col bg-tuxedo border border-teal-line rounded-xl p-4 min-h-[180px]">
            <div className="flex items-center justify-between mb-2.5 pb-2 border-b border-teal-line">
              <div className="flex items-center gap-2">
                <Clock className="w-3.5 h-3.5 text-signal-orange-soft" />
                <h4 className="text-xs font-bold uppercase tracking-wider text-custard">
                  Live Event Stream
                </h4>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={copyTranscript}
                  className="flex items-center gap-1 text-[11px] text-muted-mist hover:text-ice-white transition-colors cursor-pointer"
                >
                  {copied ? <Check className="w-3 h-3 text-aurora" /> : <Copy className="w-3 h-3" />}
                  <span>{copied ? 'Copied' : 'Copy'}</span>
                </button>
                <button
                  onClick={() => setShowTwimlModal(true)}
                  className="flex items-center gap-1 text-[11px] text-muted-mist hover:text-ice-white transition-colors cursor-pointer"
                >
                  <FileCode className="w-3 h-3 text-petrol-mist" />
                  <span>{carrierXmlLabel}</span>
                </button>
              </div>
            </div>

            <div className="flex-1 space-y-1.5 overflow-y-auto pr-1 max-h-[220px]">
              {session.events.length === 0 ? (
                <p className="text-xs text-subtle-teal italic py-2 text-center">Connecting...</p>
              ) : (
                session.events.map((evt) => (
                  <div
                    key={evt.id}
                    className={`p-2 rounded-lg border text-xs flex items-center justify-between ${
                      evt.type === 'error'
                        ? 'bg-bordeaux/25 border-bordeaux-light/45 text-bordeaux-light'
                        : evt.type === 'amd' && evt.title.includes('Voicemail')
                        ? 'bg-signal-orange/15 border-signal-orange/45 text-signal-orange-soft'
                        : evt.type === 'speech'
                        ? 'bg-petrol/35 border-petrol-bright/50 text-cream'
                        : evt.type === 'recording'
                        ? 'bg-petrol/25 border-petrol-bright/40 text-petrol-mist'
                        : evt.title.includes('Approved') || (evt.type === 'dtmf' && evt.title.includes('Valid'))
                        ? 'bg-aurora/12 border-aurora/35 text-aurora'
                        : evt.title.includes('Hold') || evt.title.includes('Awaiting')
                        ? 'bg-lemon/12 border-lemon/35 text-lemon'
                        : 'bg-deep-teal/70 border-teal-line text-cream'
                    }`}
                  >
                    <div className="min-w-0 pr-2">
                      <div>
                        <span className="font-semibold text-ice-white mr-2">[{evt.type.toUpperCase()}]</span>
                        <span>{evt.title}</span>
                      </div>
                      {evt.type === 'error' && evt.description && (
                        <p className="text-[11px] text-cream/85 mt-1 leading-snug break-words">
                          {evt.description}
                        </p>
                      )}
                    </div>
                    <span className="text-[10px] text-subtle-teal font-mono tabular-nums shrink-0">
                      {new Date(evt.timestamp).toLocaleTimeString()}
                    </span>
                  </div>
                ))
              )}
              <div ref={eventsEndRef} />
            </div>
          </div>
        </div>
      )}

      {/* Carrier Voice XML Modal */}
      {showTwimlModal && session && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-tuxedo/85 backdrop-blur-md">
          <div className="bg-deep-teal-card border border-teal-line-strong rounded-xl max-w-lg w-full p-4">
            <div className="flex items-center justify-between mb-2 pb-2 border-b border-teal-line">
              <h3 className="text-xs font-bold text-ice-white uppercase">
                Generated {carrierXmlLabel} ({(session.carrier || 'twilio').toUpperCase()})
              </h3>
              <button
                onClick={() => setShowTwimlModal(false)}
                className="text-xs px-2.5 py-1 bg-tuxedo hover:bg-deep-teal-hover text-cream border border-teal-line rounded cursor-pointer"
              >
                Close
              </button>
            </div>
            <pre className="p-3 rounded-lg bg-tuxedo border border-teal-line text-[11px] font-mono text-petrol-mist overflow-x-auto leading-relaxed">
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
