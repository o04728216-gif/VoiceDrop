import React, { useState, useRef, useEffect } from 'react';
import {
  Phone,
  Play,
  Volume2,
  CheckCircle,
  AlertCircle,
  Loader2,
  KeyRound,
  Sparkles,
  RefreshCw,
  MessageSquare,
  ShieldCheck,
  AlertTriangle,
  RotateCcw,
  SlidersHorizontal,
  UserCheck,
  Cpu,
  PauseCircle,
  X,
} from 'lucide-react';
import { VOICE_PROFILES } from '../utils/constants';
import { validateUsPhoneNumber } from '../utils/phoneFormat';
import { getDeviceHeaders } from '../utils/deviceSession';
import { TwilioConfig, TelephonyCarrier } from '../types/telephony';

interface ControlCenterProps {
  onLaunchCall: (params: {
    to: string;
    introGreeting: string;
    message: string;
    verificationMode?: 'manual' | 'auto';
    holdMessage?: string;
    expectedCode?: string;
    invalidMessage?: string;
    successMessage?: string;
    maxAttempts?: number;
    voice: string;
    inputMode: 'dtmf' | 'speech' | 'dtmf speech';
    numDigits: number;
    keypadActions: Record<string, string>;
    carrier?: TelephonyCarrier;
    autoHangupOnVoicemail?: boolean;
    recordCall?: boolean;
  }) => Promise<void>;
  isLoading: boolean;
  activeCall: boolean;
  mode: 'live' | 'simulator';
  hasGemini: boolean;
  twilioConfig: TwilioConfig | null;
  activeCarrier?: TelephonyCarrier;
  onChangeActiveCarrier?: (carrier: TelephonyCarrier) => void;
}

const STORAGE_PREFIX = 'voicedrop_prompts_';
const STORAGE_KEYS = {
  introGreeting: `${STORAGE_PREFIX}introGreeting`,
  script: `${STORAGE_PREFIX}script`,
  holdMessage: `${STORAGE_PREFIX}holdMessage`,
  invalidMessage: `${STORAGE_PREFIX}invalidMessage`,
  successMessage: `${STORAGE_PREFIX}successMessage`,
  numDigits: `${STORAGE_PREFIX}maxDigits_v2`,
  voice: `${STORAGE_PREFIX}voice`,
  verificationMode: `${STORAGE_PREFIX}verificationMode`,
  maxAttempts: `${STORAGE_PREFIX}maxAttempts`,
  isCustomEdited: `${STORAGE_PREFIX}isCustomEdited`,
  recipientPhone: `${STORAGE_PREFIX}recipientPhone`,
  autoHangupOnVoicemail: `${STORAGE_PREFIX}autoHangupOnVoicemail`,
  recordCall: `${STORAGE_PREFIX}recordCall`,
  expectedCode: `${STORAGE_PREFIX}expectedCode`,
  updatedAt: `${STORAGE_PREFIX}updatedAt`,
};

function getDefaultTemplate(digits: number) {
  const isFlexible = digits >= 8;
  return {
    introGreeting: 'Hello, thank you for answering. This is an automated security verification call.',
    script: isFlexible
      ? 'Please enter your authorization code on your phone keypad now, followed by the pound sign.'
      : `Please enter your ${digits}-digit authorization code on your phone keypad now, followed by the pound sign.`,
    holdMessage: 'Kindly hold while your information is being processed.',
    invalidMessage: isFlexible
      ? 'That code is incorrect. Please re-enter your code on your keypad now, followed by the pound sign.'
      : `That code is incorrect. Please re-enter your ${digits}-digit code on your keypad now, followed by the pound sign.`,
    successMessage: 'Thank you. Your code has been verified successfully. Your request has been confirmed. Goodbye.',
  };
}

export const ControlCenter: React.FC<ControlCenterProps> = ({
  onLaunchCall,
  isLoading,
  activeCall,
  mode,
  hasGemini,
  activeCarrier = 'twilio',
  onChangeActiveCarrier,
}) => {
  const [rawPhone, setRawPhone] = useState<string>(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.recipientPhone);
    if (saved !== null) {
      // Discard any legacy corrupted value that started with repeated 1s
      if (/^\+?1{2,}/.test(saved.replace(/\D/g, ''))) {
        return '';
      }
      return saved;
    }
    return '';
  });
  const phoneInputRef = useRef<HTMLInputElement>(null);
  const [isEnhancing, setIsEnhancing] = useState(false);
  const [activeTab, setActiveTab] = useState<'main' | 'prompts'>('main');

  // Persistent settings with localStorage (defaults to up to 16 digits with # submission)
  const [numDigits, setNumDigitsState] = useState<number>(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.numDigits);
    const parsed = saved ? Number(saved) : 16;
    return Number.isFinite(parsed) ? Math.min(16, Math.max(1, parsed)) : 16;
  });

  const [selectedVoice, setSelectedVoiceState] = useState<string>(() => {
    return localStorage.getItem(STORAGE_KEYS.voice) || 'Polly.Joanna';
  });

  const [verificationMode, setVerificationModeState] = useState<'manual' | 'auto'>(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.verificationMode);
    return (saved as 'manual' | 'auto') || 'manual';
  });

  const [isCustomEdited, setIsCustomEdited] = useState<boolean>(() => {
    return localStorage.getItem(STORAGE_KEYS.isCustomEdited) === 'true';
  });

  const [holdMessage, setHoldMessageState] = useState<string>(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.holdMessage);
    return saved !== null ? saved : 'Kindly hold while your information is being processed.';
  });

  // 2. Immediate message played right when phone answers
  const [introGreeting, setIntroGreetingState] = useState<string>(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.introGreeting);
    return saved !== null
      ? saved
      : 'Hello, thank you for answering. This is an automated security verification call.';
  });

  // 3. Expected valid code (used in auto mode)
  const [expectedCode, setExpectedCodeState] = useState<string>(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.expectedCode);
    return saved !== null ? saved : '48291042';
  });

  // 4. Message requesting the code
  const [script, setScriptState] = useState<string>(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.script);
    return saved !== null
      ? saved
      : 'Please enter your authorization code on your phone keypad now, followed by the pound sign.';
  });

  // 5. Invalid code message (plays if code is incorrect so user can retry)
  const [invalidMessage, setInvalidMessageState] = useState<string>(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.invalidMessage);
    return saved !== null
      ? saved
      : 'That code is incorrect. Please re-enter your code on your keypad now, followed by the pound sign.';
  });

  // 6. Message after valid code is collected
  const [successMessage, setSuccessMessageState] = useState<string>(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.successMessage);
    return saved !== null
      ? saved
      : 'Thank you. Your code has been verified successfully. Your request has been confirmed. Goodbye.';
  });

  const [maxAttempts, setMaxAttemptsState] = useState<number>(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.maxAttempts);
    return saved ? Number(saved) : 3;
  });

  const [autoHangupOnVoicemail, setAutoHangupOnVoicemailState] = useState<boolean>(() => {
    return localStorage.getItem(STORAGE_KEYS.autoHangupOnVoicemail) === 'true';
  });

  const [recordCall, setRecordCallState] = useState<boolean>(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.recordCall);
    return saved !== null ? saved === 'true' : true;
  });

  const promptSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const promptsHydratedRef = useRef(false);

  const setExpectedCode = (val: string) => {
    setExpectedCodeState(val);
    localStorage.setItem(STORAGE_KEYS.expectedCode, val);
  };

  // Hydrate last inputted spoken prompts from per-device server cache if newer than localStorage
  useEffect(() => {
    let active = true;
    const hydrate = async () => {
      try {
        const res = await fetch('/api/prompts', { headers: getDeviceHeaders() });
        if (!res.ok || !active) return;
        const data = await res.json();
        const remote = data?.prompts;
        const localUpdatedAt = Number(localStorage.getItem(STORAGE_KEYS.updatedAt) || '0');
        if (remote && typeof remote === 'object' && Number(remote.updatedAt || 0) > localUpdatedAt) {
          if (typeof remote.introGreeting === 'string') {
            setIntroGreetingState(remote.introGreeting);
            localStorage.setItem(STORAGE_KEYS.introGreeting, remote.introGreeting);
          }
          if (typeof remote.script === 'string') {
            setScriptState(remote.script);
            localStorage.setItem(STORAGE_KEYS.script, remote.script);
          }
          if (typeof remote.holdMessage === 'string') {
            setHoldMessageState(remote.holdMessage);
            localStorage.setItem(STORAGE_KEYS.holdMessage, remote.holdMessage);
          }
          if (typeof remote.invalidMessage === 'string') {
            setInvalidMessageState(remote.invalidMessage);
            localStorage.setItem(STORAGE_KEYS.invalidMessage, remote.invalidMessage);
          }
          if (typeof remote.successMessage === 'string') {
            setSuccessMessageState(remote.successMessage);
            localStorage.setItem(STORAGE_KEYS.successMessage, remote.successMessage);
          }
          if (typeof remote.voice === 'string' && remote.voice) {
            setSelectedVoiceState(remote.voice);
            localStorage.setItem(STORAGE_KEYS.voice, remote.voice);
          }
          if (typeof remote.expectedCode === 'string') {
            setExpectedCodeState(remote.expectedCode);
            localStorage.setItem(STORAGE_KEYS.expectedCode, remote.expectedCode);
          }
          localStorage.setItem(STORAGE_KEYS.isCustomEdited, 'true');
          localStorage.setItem(STORAGE_KEYS.updatedAt, String(remote.updatedAt));
          setIsCustomEdited(true);
        }
      } catch {
        // Offline or dev reload; localStorage remains source of truth
      } finally {
        promptsHydratedRef.current = true;
      }
    };
    void hydrate();
    return () => {
      active = false;
    };
  }, []);

  // Debounced server sync whenever spoken prompts change
  useEffect(() => {
    if (!promptsHydratedRef.current || !isCustomEdited) return;
    const ts = Date.now();
    localStorage.setItem(STORAGE_KEYS.updatedAt, String(ts));
    if (promptSyncTimerRef.current) clearTimeout(promptSyncTimerRef.current);
    promptSyncTimerRef.current = setTimeout(() => {
      void fetch('/api/prompts', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          ...getDeviceHeaders(),
        },
        body: JSON.stringify({
          introGreeting,
          script,
          holdMessage,
          invalidMessage,
          successMessage,
          voice: selectedVoice,
          numDigits,
          verificationMode,
          expectedCode,
          maxAttempts,
          updatedAt: ts,
        }),
      }).catch(() => {});
    }, 350);
    return () => {
      if (promptSyncTimerRef.current) clearTimeout(promptSyncTimerRef.current);
    };
  }, [
    introGreeting,
    script,
    holdMessage,
    invalidMessage,
    successMessage,
    selectedVoice,
    numDigits,
    verificationMode,
    expectedCode,
    maxAttempts,
    isCustomEdited,
  ]);

  // Persistent setters ensuring prompts stay as last edited and never change on refresh
  const setIntroGreeting = (val: string) => {
    setIntroGreetingState(val);
    localStorage.setItem(STORAGE_KEYS.introGreeting, val);
    localStorage.setItem(STORAGE_KEYS.isCustomEdited, 'true');
    setIsCustomEdited(true);
  };

  const setScript = (val: string) => {
    setScriptState(val);
    localStorage.setItem(STORAGE_KEYS.script, val);
    localStorage.setItem(STORAGE_KEYS.isCustomEdited, 'true');
    setIsCustomEdited(true);
  };

  const setHoldMessage = (val: string) => {
    setHoldMessageState(val);
    localStorage.setItem(STORAGE_KEYS.holdMessage, val);
    localStorage.setItem(STORAGE_KEYS.isCustomEdited, 'true');
    setIsCustomEdited(true);
  };

  const setInvalidMessage = (val: string) => {
    setInvalidMessageState(val);
    localStorage.setItem(STORAGE_KEYS.invalidMessage, val);
    localStorage.setItem(STORAGE_KEYS.isCustomEdited, 'true');
    setIsCustomEdited(true);
  };

  const setSuccessMessage = (val: string) => {
    setSuccessMessageState(val);
    localStorage.setItem(STORAGE_KEYS.successMessage, val);
    localStorage.setItem(STORAGE_KEYS.isCustomEdited, 'true');
    setIsCustomEdited(true);
  };

  const setNumDigits = (digits: number) => {
    setNumDigitsState(digits);
    localStorage.setItem(STORAGE_KEYS.numDigits, String(digits));
  };

  const setSelectedVoice = (voice: string) => {
    setSelectedVoiceState(voice);
    localStorage.setItem(STORAGE_KEYS.voice, voice);
  };

  const setVerificationMode = (mode: 'manual' | 'auto') => {
    setVerificationModeState(mode);
    localStorage.setItem(STORAGE_KEYS.verificationMode, mode);
  };

  const setMaxAttempts = (attempts: number) => {
    setMaxAttemptsState(attempts);
    localStorage.setItem(STORAGE_KEYS.maxAttempts, String(attempts));
  };

  const setAutoHangupOnVoicemail = (enabled: boolean) => {
    setAutoHangupOnVoicemailState(enabled);
    localStorage.setItem(STORAGE_KEYS.autoHangupOnVoicemail, String(enabled));
  };

  const setRecordCall = (enabled: boolean) => {
    setRecordCallState(enabled);
    localStorage.setItem(STORAGE_KEYS.recordCall, String(enabled));
  };

  const handleResetPromptsToDefault = () => {
    const tpl = getDefaultTemplate(numDigits);
    setIntroGreetingState(tpl.introGreeting);
    setScriptState(tpl.script);
    setHoldMessageState(tpl.holdMessage);
    setInvalidMessageState(tpl.invalidMessage);
    setSuccessMessageState(tpl.successMessage);

    localStorage.removeItem(STORAGE_KEYS.introGreeting);
    localStorage.removeItem(STORAGE_KEYS.script);
    localStorage.removeItem(STORAGE_KEYS.holdMessage);
    localStorage.removeItem(STORAGE_KEYS.invalidMessage);
    localStorage.removeItem(STORAGE_KEYS.successMessage);
    localStorage.removeItem(STORAGE_KEYS.isCustomEdited);
    localStorage.removeItem(STORAGE_KEYS.updatedAt);
    setIsCustomEdited(false);
    void fetch('/api/prompts', { method: 'DELETE', headers: getDeviceHeaders() }).catch(() => {});
  };

  const phoneValidation = validateUsPhoneNumber(rawPhone);
  const isExpectedCodeValid =
    verificationMode !== 'auto' ||
    (expectedCode.trim().length >= 1 && expectedCode.trim().length <= numDigits);

  const handlePhoneChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    // Pure zero-interference input: keep exact digits/symbols typed by user without
    // ever auto-inserting '+1', parentheses, or hyphens during typing.
    const next = e.target.value.replace(/[^0-9+\-() ]/g, '');
    setRawPhone(next);
    localStorage.setItem(STORAGE_KEYS.recipientPhone, next);
  };

  const handleClearPhone = () => {
    setRawPhone('');
    localStorage.setItem(STORAGE_KEYS.recipientPhone, '');
    requestAnimationFrame(() => {
      phoneInputRef.current?.focus();
    });
  };

  const generateRandomCode = (len: number) => {
    let result = '';
    for (let i = 0; i < len; i++) {
      result += Math.floor(Math.random() * 10);
    }
    return result;
  };

  const handleDigitLengthChange = (digits: number) => {
    const clamped = Math.min(16, Math.max(1, digits));
    setNumDigits(clamped);
    const sampleLen = clamped >= 12 ? 8 : clamped;
    const newCode = generateRandomCode(sampleLen);
    setExpectedCode(newCode);

    // If user has customized their prompts, DO NOT overwrite them! Keep as last edited.
    if (!isCustomEdited) {
      const tpl = getDefaultTemplate(clamped);
      setIntroGreetingState(tpl.introGreeting);
      setScriptState(tpl.script);
      setHoldMessageState(tpl.holdMessage);
      setInvalidMessageState(tpl.invalidMessage);
      setSuccessMessageState(tpl.successMessage);
    }
  };

  const handleRandomizeCode = () => {
    const len = expectedCode.length >= 4 && expectedCode.length <= numDigits ? expectedCode.length : Math.min(8, numDigits);
    setExpectedCode(generateRandomCode(len));
  };

  const handleAiPolish = async () => {
    if (!hasGemini) return;
    try {
      setIsEnhancing(true);
      const res = await fetch('/api/ai/enhance-script', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getDeviceHeaders() },
        body: JSON.stringify({
          prompt: `${introGreeting}. ${script}`,
          useCase: `Up to ${numDigits}-digit code verification (# to submit) with manual review`,
        }),
      });
      const data = await res.json();
      if (data.script) setScript(data.script);
    } catch (err) {
      console.error(err);
    } finally {
      setIsEnhancing(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!phoneValidation.isValid || !isExpectedCodeValid) return;

    onLaunchCall({
      to: phoneValidation.e164,
      introGreeting,
      message: script,
      verificationMode,
      holdMessage,
      expectedCode: verificationMode === 'auto' ? expectedCode.trim() : undefined,
      invalidMessage,
      successMessage,
      maxAttempts,
      voice: selectedVoice,
      inputMode: 'dtmf speech',
      numDigits,
      keypadActions: {
        code: `${numDigits}-Digit Code Collection`,
      },
      carrier: activeCarrier,
      autoHangupOnVoicemail,
      recordCall,
    });
  };

  return (
    <div className="bg-deep-teal-card border border-teal-line rounded-xl p-5 lg:p-6">
      <form onSubmit={handleSubmit} className="space-y-4">
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b border-teal-line">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-lg bg-petrol/45 border border-petrol-bright/50 text-signal-orange-soft">
              <KeyRound className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-ice-white tracking-tight">
                Code Collector Dispatcher
              </h2>
              <p className="text-xs text-custard/80">
                Live Operator Controls &bull; Interactive Voice Prompts
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {mode === 'simulator' ? (
              <div className="text-[11px] font-medium px-2.5 py-0.5 rounded-md bg-tuxedo text-custard border border-teal-line">
                Simulator Mode
              </div>
            ) : (
              <div className="flex items-center gap-1.5 bg-tuxedo px-2 py-1 rounded-lg border border-teal-line text-xs">
                <span className="text-[10px] text-custard/75 font-semibold uppercase">Carrier:</span>
                <select
                  value={activeCarrier}
                  onChange={(e) => onChangeActiveCarrier && onChangeActiveCarrier(e.target.value as TelephonyCarrier)}
                  className="bg-deep-teal border border-teal-line-strong rounded px-1.5 py-0.5 text-xs text-aurora font-semibold font-mono focus:outline-none focus:border-signal-orange"
                >
                  <option value="twilio">Twilio</option>
                  <option value="plivo">Plivo</option>
                  <option value="telnyx">Telnyx</option>
                  <option value="signalwire">SignalWire</option>
                  <option value="fonoster">Fonoster</option>
                </select>
              </div>
            )}
          </div>
        </div>

        {/* Verification Authority Mode Selector */}
        <div className="p-3 rounded-xl bg-tuxedo border border-teal-line space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-ice-white flex items-center gap-1.5">
              <SlidersHorizontal className="w-3.5 h-3.5 text-petrol-mist" />
              <span>Code Verification Mode</span>
            </span>
            <span className="text-[10px] uppercase font-bold tracking-wider text-signal-orange-soft">
              {verificationMode === 'manual' ? 'Live Manual Authority' : 'Auto Preset Match'}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setVerificationMode('manual')}
              className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                verificationMode === 'manual'
                  ? 'bg-petrol/55 border-signal-orange text-ice-white ring-1 ring-signal-orange/35'
                  : 'bg-deep-teal/70 border-teal-line text-muted-mist hover:text-ice-white hover:border-teal-line-strong'
              }`}
            >
              <div className={`flex items-center gap-1.5 font-bold text-xs ${verificationMode === 'manual' ? 'text-custard' : 'text-cream'}`}>
                <UserCheck className="w-3.5 h-3.5 text-signal-orange-soft" />
                <span>Manual Operator (You)</span>
              </div>
              <p className="text-[10px] text-muted-mist mt-0.5 leading-snug">
                You decide live if code is valid or invalid. Caller waits on hold.
              </p>
            </button>

            <button
              type="button"
              onClick={() => setVerificationMode('auto')}
              className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                verificationMode === 'auto'
                  ? 'bg-petrol/55 border-signal-orange text-ice-white ring-1 ring-signal-orange/35'
                  : 'bg-deep-teal/70 border-teal-line text-muted-mist hover:text-ice-white hover:border-teal-line-strong'
              }`}
            >
              <div className={`flex items-center gap-1.5 font-bold text-xs ${verificationMode === 'auto' ? 'text-custard' : 'text-cream'}`}>
                <Cpu className="w-3.5 h-3.5 text-petrol-mist" />
                <span>Auto Match Preset</span>
              </div>
              <p className="text-[10px] text-muted-mist mt-0.5 leading-snug">
                System automatically checks code against preset code.
              </p>
            </button>
          </div>
        </div>

        {/* Sub-navigation tabs between Main Setup and Voice Messages */}
        <div className="flex items-center p-1 bg-tuxedo rounded-lg border border-teal-line text-xs">
          <button
            type="button"
            onClick={() => setActiveTab('main')}
            className={`flex-1 py-1.5 px-3 rounded-md transition-all cursor-pointer ${
              activeTab === 'main'
                ? 'bg-signal-orange text-tuxedo font-bold'
                : 'text-muted-mist font-medium hover:text-cream'
            }`}
          >
            Target &amp; Call Setup
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('prompts')}
            className={`flex-1 py-1.5 px-3 rounded-md transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
              activeTab === 'prompts'
                ? 'bg-signal-orange text-tuxedo font-bold'
                : 'text-muted-mist font-medium hover:text-cream'
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5" />
            <span>Spoken Prompts &amp; Hold Audio</span>
            {isCustomEdited && (
              <span className={`w-1.5 h-1.5 rounded-full ${activeTab === 'prompts' ? 'bg-tuxedo' : 'bg-aurora'}`} title="Custom prompts saved"></span>
            )}
          </button>
        </div>

        {activeTab === 'main' ? (
          <>
            {/* 1. Recipient Phone Number */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-semibold text-custard">
                  Recipient Phone Number (US) <span className="text-bordeaux-light">*</span>
                </label>
                {mode === 'simulator' && !rawPhone && (
                  <button
                    type="button"
                    onClick={() => {
                      setRawPhone('5553829104');
                      localStorage.setItem(STORAGE_KEYS.recipientPhone, '5553829104');
                    }}
                    className="text-[11px] text-signal-orange-soft hover:text-signal-orange font-medium cursor-pointer"
                  >
                    Fill Demo Number
                  </button>
                )}
              </div>
              <div className="relative flex items-center">
                <div className="absolute inset-y-0 left-0 pl-3 pr-2.5 flex items-center gap-1.5 pointer-events-none border-r border-teal-line select-none">
                  <span className="text-sm leading-none">🇺🇸</span>
                  <span className="text-[11px] font-mono font-semibold text-custard/80">US</span>
                </div>
                <input
                  ref={phoneInputRef}
                  type="tel"
                  inputMode="tel"
                  autoComplete="off"
                  value={rawPhone}
                  onChange={handlePhoneChange}
                  placeholder="Enter 10-digit number (e.g. 2125550199)"
                  className={`w-full pl-[4.1rem] pr-28 py-2 bg-tuxedo border rounded-lg text-sm font-mono tabular-nums text-ice-white placeholder-subtle-teal focus:outline-none transition-all ${
                    phoneValidation.isValid
                      ? 'border-aurora/55 focus:border-aurora'
                      : rawPhone.length > 0
                      ? 'border-bordeaux-light/60 focus:border-bordeaux-light'
                      : 'border-teal-line focus:border-signal-orange'
                  }`}
                />
                <div className="absolute inset-y-0 right-0 pr-2.5 flex items-center gap-1.5 text-xs">
                  {rawPhone.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearPhone}
                      className="p-1 rounded text-subtle-teal hover:text-ice-white hover:bg-deep-teal-hover transition-colors cursor-pointer"
                      title="Clear phone number"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <div className="pointer-events-none flex items-center">
                    {phoneValidation.isValid ? (
                      <span className="flex items-center gap-1 text-aurora font-semibold font-mono text-[11px]">
                        <CheckCircle className="w-3.5 h-3.5" />
                        <span>Valid</span>
                      </span>
                    ) : rawPhone.length > 0 ? (
                      <span className="text-bordeaux-light text-[11px] font-medium flex items-center gap-1">
                        <AlertCircle className="w-3.5 h-3.5" />
                        <span>Check #</span>
                      </span>
                    ) : (
                      <Phone className="w-3.5 h-3.5 text-subtle-teal" />
                    )}
                  </div>
                </div>
              </div>
              {phoneValidation.isValid ? (
                <p className="text-[11px] text-aurora/90 font-mono tabular-nums mt-1">
                  Target E.164: {phoneValidation.e164} • +1 {phoneValidation.formattedNational}
                </p>
              ) : rawPhone.length > 0 ? (
                <p className="text-[11px] text-bordeaux-light mt-1">{phoneValidation.error}</p>
              ) : null}
            </div>

            {/* 2. Max Code Length (# Submits Immediately) */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-semibold text-custard">
                  Max Code Length (<code className="text-signal-orange-soft font-mono">#</code> Submits Immediately)
                </label>
                <span className="text-[10px] font-mono text-petrol-mist">
                  1–{numDigits} Digits Supported
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {[
                  { count: 16, label: 'Up to 16', sub: 'Any + # (Recommended)' },
                  { count: 12, label: 'Up to 12', sub: 'Account / Ref #' },
                  { count: 8, label: 'Up to 8', sub: '8-Digit Code' },
                  { count: 6, label: 'Up to 6', sub: 'Short OTP / PIN' },
                ].map(({ count, label, sub }) => (
                  <button
                    key={count}
                    type="button"
                    onClick={() => handleDigitLengthChange(count)}
                    className={`py-2 px-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                      numDigits === count
                        ? 'bg-signal-orange text-tuxedo border-signal-orange font-bold'
                        : 'bg-tuxedo text-cream border-teal-line hover:border-teal-line-strong hover:text-ice-white'
                    }`}
                  >
                    <div className="text-xs font-bold font-mono">{label}</div>
                    <div className={`text-[10px] truncate ${numDigits === count ? 'text-tuxedo/80 font-semibold' : 'text-muted-mist'}`}>
                      {sub}
                    </div>
                  </button>
                ))}
              </div>

              <div className="flex items-center justify-between gap-2 mt-2 text-[11px] text-muted-mist">
                <span>
                  Captures any code as soon as <strong className="text-ice-white">#</strong> is pressed (e.g. 8 digits + <code className="text-signal-orange-soft">#</code>) or at <strong className="text-ice-white">{numDigits} digits</strong>.
                </span>
                <select
                  value={numDigits}
                  onChange={(e) => handleDigitLengthChange(Number(e.target.value))}
                  className="bg-tuxedo border border-teal-line rounded px-2 py-1 text-[11px] font-mono text-custard focus:outline-none focus:border-signal-orange shrink-0"
                  title="Custom maximum digit limit (4 to 16)"
                >
                  {[4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map((n) => (
                    <option key={n} value={n}>
                      Max {n}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* 3. Immediate Pickup Message Preview */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-semibold text-custard">
                  Immediate Message on Pickup
                </label>
                <span className="text-[11px] text-subtle-teal">Plays first when recipient answers</span>
              </div>
              <textarea
                rows={2}
                value={introGreeting}
                onChange={(e) => setIntroGreeting(e.target.value)}
                placeholder="Greeting spoken the instant the phone is answered..."
                className="w-full p-2.5 bg-tuxedo border border-teal-line rounded-lg text-xs text-cream placeholder-subtle-teal focus:outline-none focus:border-signal-orange leading-relaxed resize-none"
              />
            </div>

            {/* 4. Post-Code Hold Message Spoken ONLY After Keypad Code Input */}
            {verificationMode === 'manual' ? (
              <div className="p-3 rounded-xl bg-tuxedo border border-lemon/30 space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-ice-white flex items-center gap-1.5">
                    <PauseCircle className="w-3.5 h-3.5 text-lemon" />
                    <span>Post-Code Hold Message</span>
                  </label>
                  <span className="text-[10px] text-lemon font-mono font-semibold">
                    Plays ONLY after code + # (up to {numDigits})
                  </span>
                </div>
                <input
                  type="text"
                  value={holdMessage}
                  onChange={(e) => setHoldMessage(e.target.value)}
                  className="w-full px-3 py-1.5 bg-deep-teal border border-lemon/35 rounded-lg text-xs text-custard focus:outline-none focus:border-lemon"
                />
                <p className="text-[11px] text-muted-mist leading-tight">
                  Played strictly after the caller submits their code (1–{numDigits} digits via # or max length) while awaiting your [Approve] or [Reject] decision.
                </p>
              </div>
            ) : (
              <div className="p-3 rounded-xl bg-tuxedo border border-aurora/30 space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-ice-white flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-aurora" />
                    <span>Preset Target Code (1–{numDigits} Digits)</span>
                  </label>
                  <button
                    type="button"
                    onClick={handleRandomizeCode}
                    className="inline-flex items-center gap-1 text-[11px] text-signal-orange-soft hover:text-signal-orange font-medium cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                    <span>Randomize</span>
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    maxLength={numDigits}
                    value={expectedCode}
                    onChange={(e) => setExpectedCode(e.target.value.replace(/\D/g, '').slice(0, numDigits))}
                    placeholder={`1–${numDigits} digits`}
                    className="w-full px-3 py-1.5 bg-deep-teal border border-teal-line-strong rounded-lg text-base font-mono tabular-nums font-bold tracking-widest text-aurora focus:outline-none focus:border-aurora"
                  />
                  <span className="text-xs text-muted-mist font-mono tabular-nums shrink-0">
                    {expectedCode.length}/{numDigits} max
                  </span>
                </div>
                {!isExpectedCodeValid && (
                  <p className="text-[11px] text-lemon">
                    Preset code must be between 1 and {numDigits} digits.
                  </p>
                )}
              </div>
            )}

            {/* 5. Voicemail Detection & Live Voice Recording */}
            <div className="p-3 rounded-xl bg-tuxedo border border-teal-line space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-ice-white">
                  Voicemail Detection &amp; Call Recording
                </span>
                <span className="text-[10px] font-mono text-aurora font-semibold">
                  AMD + Speech Active
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                <label className="flex items-center justify-between p-2 rounded-lg bg-deep-teal border border-teal-line cursor-pointer hover:border-teal-line-strong">
                  <div>
                    <span className="font-semibold text-cream block text-[11px]">
                      Record Voice &amp; Talks
                    </span>
                    <span className="text-[10px] text-muted-mist">
                      Save audio for Call History
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={recordCall}
                    onChange={(e) => setRecordCall(e.target.checked)}
                    className="w-4 h-4 accent-signal-orange rounded cursor-pointer"
                  />
                </label>

                <label className="flex items-center justify-between p-2 rounded-lg bg-deep-teal border border-teal-line cursor-pointer hover:border-teal-line-strong">
                  <div>
                    <span className="font-semibold text-cream block text-[11px]">
                      Auto-End on Voicemail
                    </span>
                    <span className="text-[10px] text-muted-mist">
                      {autoHangupOnVoicemail
                        ? 'Hangs up if machine'
                        : 'Silent on VM (plays if human picks up)'}
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={autoHangupOnVoicemail}
                    onChange={(e) => setAutoHangupOnVoicemail(e.target.checked)}
                    className="w-4 h-4 accent-lemon rounded cursor-pointer"
                  />
                </label>
              </div>
            </div>

            {/* 5. Voice Engine Selection */}
            <div>
              <label className="text-xs font-semibold text-custard block mb-1">
                Synthetic Voice Profile
              </label>
              <div className="relative">
                <select
                  value={selectedVoice}
                  onChange={(e) => setSelectedVoice(e.target.value)}
                  className="w-full py-1.5 px-3 bg-tuxedo border border-teal-line rounded-lg text-xs text-cream focus:outline-none focus:border-signal-orange appearance-none pr-8"
                >
                  {VOICE_PROFILES.map((v) => (
                    <option key={v.id} value={v.id} className="bg-deep-teal text-ice-white">
                      {v.name} ({v.accent})
                    </option>
                  ))}
                </select>
                <div className="absolute inset-y-0 right-0 pr-3 flex items-center pointer-events-none text-petrol-mist">
                  <Volume2 className="w-3.5 h-3.5" />
                </div>
              </div>
            </div>
          </>
        ) : (
          /* PROMPTS & RETRY FLOW TAB */
          <div className="space-y-3.5">
            {/* Persistence Status Header */}
            <div className="flex items-center justify-between pb-2 border-b border-teal-line">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold uppercase tracking-wider text-custard">
                  Custom Spoken Voice Prompts
                </span>
                {isCustomEdited && (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-aurora/10 text-aurora border border-aurora/25 font-semibold">
                    Saved &amp; Locked
                  </span>
                )}
              </div>

              {isCustomEdited && (
                <button
                  type="button"
                  onClick={handleResetPromptsToDefault}
                  className="text-[11px] text-muted-mist hover:text-ice-white underline transition-colors cursor-pointer"
                >
                  Reset Defaults
                </button>
              )}
            </div>

            {/* Immediate Pickup Greeting */}
            <div>
              <label className="text-xs font-semibold text-custard block mb-1">
                1. Message Spoken Immediately on Pickup
              </label>
              <textarea
                rows={2}
                value={introGreeting}
                onChange={(e) => setIntroGreeting(e.target.value)}
                className="w-full p-2.5 bg-tuxedo border border-teal-line rounded-lg text-xs text-cream focus:outline-none focus:border-signal-orange resize-none"
              />
            </div>

            {/* Code Request Prompt */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-semibold text-custard">
                  2. Prompt Requesting Code (Up to {numDigits} Digits)
                </label>
                {hasGemini && (
                  <button
                    type="button"
                    onClick={handleAiPolish}
                    disabled={isEnhancing}
                    className="inline-flex items-center gap-1 text-[11px] text-signal-orange-soft hover:text-signal-orange disabled:opacity-50 cursor-pointer"
                  >
                    {isEnhancing ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
                    <span>AI Polish</span>
                  </button>
                )}
              </div>
              <textarea
                rows={2}
                value={script}
                onChange={(e) => setScript(e.target.value)}
                className="w-full p-2.5 bg-tuxedo border border-teal-line rounded-lg text-xs text-cream focus:outline-none focus:border-signal-orange resize-none"
              />
            </div>

            {/* Hold Message */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-semibold text-lemon flex items-center gap-1.5">
                  <PauseCircle className="w-3.5 h-3.5 text-lemon" />
                  <span>3. Post-Code Hold Message ("Kindly Hold / Please Wait")</span>
                </label>
                <span className="text-[10px] text-lemon/80 font-mono">
                  Spoken ONLY after keypad code input
                </span>
              </div>
              <textarea
                rows={2}
                value={holdMessage}
                onChange={(e) => setHoldMessage(e.target.value)}
                className="w-full p-2.5 bg-tuxedo border border-lemon/35 rounded-lg text-xs text-cream focus:outline-none focus:border-lemon resize-none"
              />
            </div>

            {/* Invalid Code Message (Retry Loop) */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-semibold text-bordeaux-light flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-bordeaux-light" />
                  <span>4. Invalid Code / Incorrect Password Message</span>
                </label>
                <span className="text-[10px] text-bordeaux-light/80 font-mono">Spoken on reject or cue</span>
              </div>
              <textarea
                rows={2}
                value={invalidMessage}
                onChange={(e) => setInvalidMessage(e.target.value)}
                className="w-full p-2.5 bg-tuxedo border border-bordeaux/60 rounded-lg text-xs text-cream focus:outline-none focus:border-bordeaux-light resize-none"
              />
            </div>

            {/* Confirmation Message */}
            <div>
              <label className="text-xs font-semibold text-aurora flex items-center gap-1.5 mb-1">
                <CheckCircle className="w-3.5 h-3.5 text-aurora" />
                <span>5. Confirmation Message (Spoken Once Approved)</span>
              </label>
              <textarea
                rows={2}
                value={successMessage}
                onChange={(e) => setSuccessMessage(e.target.value)}
                className="w-full p-2.5 bg-tuxedo border border-aurora/35 rounded-lg text-xs text-cream focus:outline-none focus:border-aurora resize-none"
              />
            </div>

            {/* Max Retry Limit */}
            <div className="flex items-center justify-between pt-1 text-xs text-cream">
              <span className="font-semibold flex items-center gap-1">
                <RotateCcw className="w-3.5 h-3.5 text-petrol-mist" />
                <span>Max Allowed Incorrect Attempts:</span>
              </span>
              <select
                value={maxAttempts}
                onChange={(e) => setMaxAttempts(Number(e.target.value))}
                className="py-1 px-2.5 bg-tuxedo border border-teal-line rounded-lg text-xs text-custard font-mono focus:outline-none focus:border-signal-orange"
              >
                <option value={2}>2 attempts</option>
                <option value={3}>3 attempts</option>
                <option value={5}>5 attempts</option>
              </select>
            </div>
          </div>
        )}

        {/* Launch Outbound Call Action Button */}
        <div className="pt-2">
          <button
            type="submit"
            disabled={!phoneValidation.isValid || !isExpectedCodeValid || isLoading || activeCall}
            className={`w-full py-3 px-4 rounded-lg font-extrabold text-xs tracking-wider uppercase flex items-center justify-center gap-2 transition-all select-none ${
              !phoneValidation.isValid || !isExpectedCodeValid || activeCall
                ? 'bg-deep-teal text-subtle-teal cursor-not-allowed border border-teal-line'
                : 'bg-signal-orange hover:bg-signal-orange-hover text-tuxedo cursor-pointer active:scale-[0.99]'
            }`}
          >
            {isLoading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Placing Call...</span>
              </>
            ) : activeCall ? (
              <>
                <Phone className="w-4 h-4 animate-pulse" />
                <span>Call Active in Session...</span>
              </>
            ) : (
              <>
                <Play className="w-4 h-4 fill-current" />
                <span>Launch Call ({verificationMode === 'manual' ? 'Manual Operator' : 'Auto Match'})</span>
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  );
};
