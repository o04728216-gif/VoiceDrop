import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import twilio from 'twilio';
import {
  attachFonosterVoiceServer,
  discoverFonosterEndpoints,
  dispatchFonosterOutboundCall,
  fetchFonosterRecording,
  getActiveFonosterState,
  hangupFonosterCall,
  injectOperatorAudioFrame,
  muteFonosterForVoicemail,
  sayOnFonosterCall,
  setFonosterLiveMicActive,
  startFonosterHoldMusic,
  stopFonosterHoldMusic,
  stopFonosterPlayback,
  verifyFonosterConnection,
  type FonosterCredentials,
  type FonosterSessionState,
} from './server/fonoster.ts';
import { getHoldMusicPreviewWav } from './server/holdMusic.ts';
import {
  endSimulatedCall,
  ensureSimulatedCallState,
  sayOnSimulatedCall,
  setSimulatedLiveMicActive,
  startSimulatedHoldMusic,
  stopSimulatedHoldMusic,
  stopSimulatedPlayback,
} from './server/simulatorBridge.ts';
import { attachAudioMonitorServer } from './server/audioMonitor.ts';
import { warmTtsCache } from './server/tts.ts';
import { warmSttEngine } from './server/stt.ts';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolvePort(): number {
  if (process.env.PORT) {
    const envPort = Number(process.env.PORT);
    if (!Number.isNaN(envPort) && envPort > 0) return envPort;
  }
  const portFlagIdx = process.argv.indexOf('--port');
  if (portFlagIdx !== -1 && process.argv[portFlagIdx + 1]) {
    const cliPort = Number(process.argv[portFlagIdx + 1]);
    if (!Number.isNaN(cliPort) && cliPort > 0) return cliPort;
  }
  return 3000;
}

const app = express();
const PORT = resolvePort();
const isProd = process.env.NODE_ENV === 'production';

app.set('trust proxy', true);
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

function isLocalUrl(urlOrHost: string): boolean {
  const lower = urlOrHost.toLowerCase();
  return (
    lower.includes('localhost') ||
    lower.includes('127.0.0.1') ||
    lower.includes('0.0.0.0')
  );
}

function normalizeCallerId(raw?: string): string {
  if (!raw || !raw.trim()) return '';
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return `+${digits}`;
}

function isValidPublicHttpUrl(val?: string): boolean {
  if (!val || !val.trim() || val.trim() === 'MY_APP_URL') return false;
  try {
    const parsed = new URL(val.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return !isLocalUrl(parsed.host);
  } catch {
    return false;
  }
}

// Dynamic public base URL helper that auto-detects live production domains (reverse proxy headers, Origin/Referer, stored session base URL, or APP_URL)
export function getPublicBaseUrl(req?: Request, fallbackUrl?: string): string {
  if (req) {
    const rawForwardedProto = (req.headers['x-forwarded-proto'] as string) || '';
    const forwardedProto = rawForwardedProto.split(',')[0].trim().toLowerCase();
    const rawHost = (req.headers['x-forwarded-host'] as string) || req.headers.host || '';
    const host = rawHost.split(',')[0].trim();

    const originCandidates = [
      req.body?.clientOrigin,
      req.headers.origin,
      req.headers.referer,
      fallbackUrl,
      process.env.APP_URL,
    ];

    // Check if the browser or APP_URL already tells us the exact public scheme (https vs http) for this host
    let detectedOriginProto: 'https' | 'http' | undefined;
    for (const candidate of originCandidates) {
      if (isValidPublicHttpUrl(candidate)) {
        try {
          const parsed = new URL(candidate!.trim());
          if (!host || parsed.host.toLowerCase() === host.toLowerCase()) {
            detectedOriginProto = parsed.protocol === 'https:' ? 'https' : 'http';
            break;
          }
        } catch {}
      }
    }

    if (host && !isLocalUrl(host)) {
      const hostLower = host.toLowerCase();
      const isRawIpWithPort = /^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(hostLower);
      const isHttpsDomain =
        hostLower.endsWith('.run.app') ||
        hostLower.endsWith('.sslip.io') ||
        (!isRawIpWithPort && !hostLower.includes(':'));

      const proto =
        forwardedProto === 'https' || detectedOriginProto === 'https'
          ? 'https'
          : forwardedProto === 'http' && detectedOriginProto === 'http'
          ? 'http'
          : isHttpsDomain
          ? 'https'
          : forwardedProto || req.protocol || 'https';

      return `${proto}://${host}`.replace(/\/$/, '');
    }

    for (const candidate of originCandidates) {
      if (isValidPublicHttpUrl(candidate)) {
        const parsed = new URL(candidate!.trim());
        return parsed.origin.replace(/\/$/, '');
      }
    }
  } else if (isValidPublicHttpUrl(fallbackUrl)) {
    return new URL(fallbackUrl!.trim()).origin.replace(/\/$/, '');
  }

  if (isValidPublicHttpUrl(process.env.APP_URL)) {
    return new URL(process.env.APP_URL!.trim()).origin.replace(/\/$/, '');
  }

  return `http://localhost:${PORT}`;
}

export interface SpeechTranscriptEntry {
  id: string;
  text: string;
  confidence?: number;
  timestamp: string;
  isPartial?: boolean;
}

export interface CallSession {
  id: string;
  deviceId: string;
  to: string;
  from: string;
  status: 'queued' | 'initiating' | 'ringing' | 'in-progress' | 'collecting-input' | 'awaiting-operator' | 'completed' | 'busy' | 'failed' | 'no-answer';
  answeredBy?: 'human' | 'voicemail' | 'fax' | 'unknown';
  amdRawResult?: string;
  autoHangupOnVoicemail?: boolean;
  promptsStarted?: boolean;
  humanPickedUpAfterVoicemail?: boolean;
  answeredAt?: string;
  voicemailDetectedAt?: string;
  voicemailGreetingComplete?: boolean;
  silentPollCount?: number;
  recordCall?: boolean;
  recordingUrl?: string;
  providerRecordingUrl?: string;
  recordingSid?: string;
  recordingDuration?: number;
  recordingSizeBytes?: number;
  recordingStatus?: 'recording' | 'completed' | 'failed';
  localRecordingExt?: string;
  speechTranscripts?: SpeechTranscriptEntry[];
  isRecipientSpeaking?: boolean;
  introGreeting: string;
  script: string;
  verificationMode: 'manual' | 'auto';
  holdMessage: string;
  expectedCode?: string;
  invalidMessage?: string;
  successMessage?: string;
  maxAttempts?: number;
  attempts?: number;
  codeStatus?: 'pending' | 'awaiting_operator' | 'valid' | 'invalid' | 'max_exceeded';
  pendingDigits?: string;
  submittedViaPound?: boolean;
  operatorDecision?: 'pending' | 'approved' | 'rejected';
  approvedCount?: number;
  activeCue?: { text: string; timestamp: string };
  holdMusicActive?: boolean;
  lastInvalidDigits?: string;
  voice: string;
  inputMode: 'dtmf' | 'speech' | 'dtmf speech';
  numDigits: number;
  keypadActions: Record<string, string>;
  capturedDigits?: string;
  capturedSpeech?: string;
  confidence?: number;
  duration?: number;
  isSimulated: boolean;
  carrier?: 'twilio' | 'plivo' | 'telnyx' | 'signalwire' | 'fonoster';
  providerCallSid?: string;
  publicBaseUrl?: string;
  waitPollCount?: number;
  createdAt: string;
  completedAt?: string;
  events: Array<{
    id: string;
    timestamp: string;
    type: 'system' | 'call-state' | 'playback' | 'gather' | 'dtmf' | 'speech' | 'amd' | 'recording' | 'error';
    title: string;
    description: string;
    data?: any;
  }>;
}

// Persistent /tmp storage for sessions, recordings, spoken prompts, and server-only carrier auth headers
const SESSION_CACHE_FILE = '/tmp/voicedrop-sessions.json';
const CREDENTIALS_CACHE_FILE = '/tmp/voicedrop-credentials.json';
const PROMPTS_CACHE_FILE = '/tmp/voicedrop-prompts.json';
const RECORDINGS_DIR = '/tmp/voicedrop-recordings';

try {
  fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
} catch {
  // Ignore if already exists
}

interface StoredDevicePrompts {
  introGreeting: string;
  script: string;
  holdMessage: string;
  invalidMessage: string;
  successMessage: string;
  voice?: string;
  numDigits?: number;
  verificationMode?: 'manual' | 'auto';
  expectedCode?: string;
  maxAttempts?: number;
  updatedAt: number;
}

const devicePromptsMap = new Map<string, StoredDevicePrompts>();

// Strictly device-scoped verified Fonoster endpoints (keyed by deviceId:workspaceId:accessKeyId)
const deviceVerifiedFonosterEndpoints = new Map<
  string,
  { endpoint: string; appRef?: string; source: string; updatedAt: number }
>();

function loadDevicePromptsFromDisk() {
  try {
    if (fs.existsSync(PROMPTS_CACHE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(PROMPTS_CACHE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === 'object') {
            devicePromptsMap.set(k, v as StoredDevicePrompts);
          }
        }
      }
    }
  } catch {
    // Ignore read errors
  }
}

function saveDevicePrompts(deviceId: string, prompts: Partial<StoredDevicePrompts>): StoredDevicePrompts {
  const existing = devicePromptsMap.get(deviceId);
  const merged: StoredDevicePrompts = {
    introGreeting: prompts.introGreeting ?? existing?.introGreeting ?? '',
    script: prompts.script ?? existing?.script ?? '',
    holdMessage: prompts.holdMessage ?? existing?.holdMessage ?? '',
    invalidMessage: prompts.invalidMessage ?? existing?.invalidMessage ?? '',
    successMessage: prompts.successMessage ?? existing?.successMessage ?? '',
    voice: prompts.voice ?? existing?.voice,
    numDigits: prompts.numDigits ?? existing?.numDigits,
    verificationMode: prompts.verificationMode ?? existing?.verificationMode,
    expectedCode: prompts.expectedCode ?? existing?.expectedCode,
    maxAttempts: prompts.maxAttempts ?? existing?.maxAttempts,
    updatedAt: typeof prompts.updatedAt === 'number' ? prompts.updatedAt : Date.now(),
  };
  devicePromptsMap.set(deviceId, merged);
  try {
    const entries = Object.fromEntries(Array.from(devicePromptsMap.entries()).slice(-500));
    fs.writeFileSync(PROMPTS_CACHE_FILE, JSON.stringify(entries), 'utf8');
  } catch {
    // Ignore disk write errors
  }
  return merged;
}

loadDevicePromptsFromDisk();

// Enforce favicon and webmanifest delivery across all browsers and devices in both dev and production
const FAVICON_ROUTES: Record<string, string> = {
  '/favicon.ico': 'image/x-icon',
  '/favicon.svg': 'image/svg+xml; charset=utf-8',
  '/favicon-16x16.png': 'image/png',
  '/favicon-32x32.png': 'image/png',
  '/favicon-48x48.png': 'image/png',
  '/apple-touch-icon.png': 'image/png',
  '/android-chrome-192x192.png': 'image/png',
  '/android-chrome-512x512.png': 'image/png',
  '/safari-pinned-tab.svg': 'image/svg+xml; charset=utf-8',
  '/site.webmanifest': 'application/manifest+json; charset=utf-8',
};

for (const [routePath, contentType] of Object.entries(FAVICON_ROUTES)) {
  const fileName = routePath.replace(/^\//, '');
  app.get(routePath, (_req: Request, res: Response, next: NextFunction) => {
    const candidates = [
      path.resolve(__dirname, 'public', fileName),
      path.resolve(__dirname, 'dist', fileName),
    ];
    const found = candidates.find((p) => fs.existsSync(p));
    if (!found) return next();
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(found);
  });
}

interface StoredCallCredentials {
  deviceId: string;
  carrier: string;
  authHeader?: string;
  twilioSid?: string;
  twilioToken?: string;
  plivoId?: string;
  plivoToken?: string;
  telnyxKey?: string;
  swSpace?: string;
  swProject?: string;
  swToken?: string;
  fonosterProjectId?: string;
  fonosterAccessKeyId?: string;
  fonosterAccessKeySecret?: string;
  fonosterAppRef?: string;
  fonosterEndpoint?: string;
}

const sessions = new Map<string, CallSession>();
const providerSidToCallId = new Map<string, string>();
const callCredentialsMap = new Map<string, StoredCallCredentials>();
const inFlightLocalRecordings = new Set<string>();
const fonosterImmediateCdrCheckers = new Map<string, () => void>();

function getRequestDeviceId(req: Request): string | null {
  const headerVal = req.headers['x-device-id'];
  const queryVal = req.query?.deviceId;
  const raw =
    (typeof headerVal === 'string' ? headerVal : Array.isArray(headerVal) ? headerVal[0] : '') ||
    (typeof queryVal === 'string' ? queryVal : '') ||
    '';
  const cleaned = raw.trim();
  if (/^[a-zA-Z0-9_-]{16,128}$/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

function getEffectiveMaxDigits(numDigits?: number): number {
  const n = Number(numDigits);
  if (!Number.isFinite(n) || n <= 0) return 16;
  return Math.min(16, Math.max(1, Math.floor(n)));
}

function saveCallCredentials(callId: string, creds: StoredCallCredentials) {
  callCredentialsMap.set(callId, creds);
  try {
    const entries = Object.fromEntries(Array.from(callCredentialsMap.entries()).slice(-200));
    fs.writeFileSync(CREDENTIALS_CACHE_FILE, JSON.stringify(entries), { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Ignore disk cache errors
  }
}

function getCallCredentials(callId: string, expectedDeviceId?: string): StoredCallCredentials | undefined {
  let creds = callCredentialsMap.get(callId);
  if (!creds) {
    try {
      if (fs.existsSync(CREDENTIALS_CACHE_FILE)) {
        const raw = JSON.parse(fs.readFileSync(CREDENTIALS_CACHE_FILE, 'utf8'));
        if (raw && typeof raw === 'object') {
          for (const [k, v] of Object.entries(raw)) {
            callCredentialsMap.set(k, v as StoredCallCredentials);
          }
        }
      }
    } catch {
      // Ignore read errors
    }
    creds = callCredentialsMap.get(callId);
  }
  if (!creds) return undefined;
  if (expectedDeviceId && creds.deviceId && creds.deviceId !== expectedDeviceId) {
    return undefined;
  }
  return creds;
}

function persistSessionsToDisk() {
  try {
    const list = Array.from(sessions.values()).slice(-200);
    fs.writeFileSync(SESSION_CACHE_FILE, JSON.stringify(list), 'utf8');
  } catch {
    // Ignore disk cache errors in restricted environments
  }
}

function hydrateSessionsFromDisk() {
  try {
    if (!fs.existsSync(SESSION_CACHE_FILE)) return;
    const raw = fs.readFileSync(SESSION_CACHE_FILE, 'utf8');
    const list = JSON.parse(raw) as CallSession[];
    if (Array.isArray(list)) {
      for (const s of list) {
        if (s?.id && !sessions.has(s.id)) {
          sessions.set(s.id, s);
        }
        if (s?.id && s?.providerCallSid) {
          providerSidToCallId.set(s.providerCallSid, s.id);
        }
      }
    }
  } catch {
    // Ignore parse/read errors
  }
}

hydrateSessionsFromDisk();

function getSessionById(idOrSid?: string): CallSession | undefined {
  if (!idOrSid) return undefined;
  const key = idOrSid.trim();
  if (!key) return undefined;

  if (sessions.has(key)) return sessions.get(key);
  const mappedId = providerSidToCallId.get(key);
  if (mappedId && sessions.has(mappedId)) return sessions.get(mappedId);

  hydrateSessionsFromDisk();
  if (sessions.has(key)) return sessions.get(key);
  const mappedAfterHydrate = providerSidToCallId.get(key);
  if (mappedAfterHydrate && sessions.has(mappedAfterHydrate)) {
    return sessions.get(mappedAfterHydrate);
  }

  return Array.from(sessions.values()).find(
    (s) => s.id === key || s.providerCallSid === key
  );
}

// Active Server-Sent Event clients per callId
const sseClients = new Map<string, Set<Response>>();

function broadcastEvent(callId: string, eventName: string, data: any) {
  const clients = sseClients.get(callId);
  if (clients && clients.size > 0) {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      try {
        res.write(payload);
      } catch (err) {
        console.error('Error writing SSE to client:', err);
      }
    }
  }
}

function addSessionEvent(session: CallSession, event: Omit<CallSession['events'][0], 'id' | 'timestamp'>) {
  const fullEvent = {
    ...event,
    id: `evt-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    timestamp: new Date().toISOString(),
  };
  session.events.push(fullEvent);
  persistSessionsToDisk();
  broadcastEvent(session.id, 'call-event', fullEvent);
  broadcastEvent(session.id, 'session-update', session);
  return fullEvent;
}

// System configuration endpoint (strictly isolated: NEVER leaks server env or other device credentials/numbers)
app.get('/api/config', (req: Request, res: Response) => {
  const appUrl = getPublicBaseUrl(req);
  const rawGeminiKey = (process.env.GEMINI_API_KEY || '').trim();
  const hasGemini = Boolean(rawGeminiKey && rawGeminiKey !== 'MY_GEMINI_API_KEY');

  res.json({
    hasTwilioAccountSid: false,
    hasTwilioAuthToken: false,
    hasTwilioPhoneNumber: false,
    isTwilioConfigured: false,
    configuredPhoneNumber: null,
    appUrl,
    hasGemini,
    deviceIsolated: true,
  });
});

// Audition the exact built-in soft ambient / smooth jazz hold music track in the browser
app.get('/api/hold-music/preview', (_req: Request, res: Response) => {
  try {
    const wav = getHoldMusicPreviewWav();
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Content-Length', String(wav.length));
    res.send(wav);
  } catch (err) {
    console.error('[Hold Music] Failed generating preview WAV:', err);
    res.status(500).json({ error: 'Failed to generate hold music preview.' });
  }
});

function launchHoldMusicWithTelemetry(session: CallSession): void {
  const onStateChange = (active: boolean) => {
    session.holdMusicActive = active;
    if (active) {
      addSessionEvent(session, {
        type: 'playback',
        title: 'Soft Ambient Jazz Hold Music Playing',
        description: 'Looping gently while waiting — stops automatically on any prompt, Talk Live, or Hang Up.',
        data: { holdMusic: true },
      });
    } else {
      broadcastEvent(session.id, 'session-update', session);
    }
  };

  if (session.isSimulated) {
    ensureSimulatedCallState(session.id, session.voice);
    void startSimulatedHoldMusic(session.id, { breathPauseMs: 320, onStateChange });
    return;
  }

  void startFonosterHoldMusic(session.id, {
    breathPauseMs: 320,
    onStateChange,
  });
}

// Server-Sent Events stream for real-time call telemetry (device-scoped)
app.get('/api/call/events/:callId', (req: Request, res: Response) => {
  const { callId } = req.params;
  const deviceId = getRequestDeviceId(req);
  const existingSession = getSessionById(callId);

  if (!deviceId || (existingSession && existingSession.deviceId !== deviceId)) {
    return res.status(403).json({ error: 'Access denied for this device session.' });
  }

  try {
    req.socket.setNoDelay(true);
  } catch {}

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  res.write(`data: ${JSON.stringify({ type: 'connected', callId })}\n\n`);

  if (!sseClients.has(callId)) {
    sseClients.set(callId, new Set());
  }
  sseClients.get(callId)!.add(res);

  // Send initial session data if already exists
  if (existingSession && existingSession.deviceId === deviceId) {
    res.write(`event: session-update\ndata: ${JSON.stringify(existingSession)}\n\n`);
  }

  // Heartbeat ping every 15 seconds to keep connection alive
  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    const clientSet = sseClients.get(callId);
    if (clientSet) {
      clientSet.delete(res);
      if (clientSet.size === 0) {
        sseClients.delete(callId);
      }
    }
  });
});

// Get session details (auto-reconciles cached recordings on disk)
function reconcileSessionRecordingState(s: CallSession): CallSession {
  const cached = findCachedRecordingPath(s.id);
  if (cached) {
    try {
      const stat = fs.statSync(cached.filePath);
      if (stat.size > 0) {
        s.recordingSizeBytes = stat.size;
        s.recordingStatus = 'completed';
        if (!s.recordingUrl) {
          s.recordingUrl = `/api/calls/${encodeURIComponent(s.id)}/recording?v=${stat.size}`;
        }
      }
    } catch {
      // Ignore stat error
    }
  } else if (
    s.recordingStatus === 'recording' &&
    ['completed', 'failed', 'busy', 'no-answer'].includes(s.status) &&
    s.completedAt &&
    Date.now() - new Date(s.completedAt).getTime() > 10000
  ) {
    // Never leave completed calls stuck in 'recording' state
    s.recordingStatus = undefined;
  }
  return s;
}

app.get('/api/calls/:callId', (req: Request, res: Response) => {
  const deviceId = getRequestDeviceId(req);
  if (!deviceId) {
    return res.status(403).json({ error: 'Device session required' });
  }
  const session = getSessionById(req.params.callId);
  if (!session || session.deviceId !== deviceId) {
    return res.status(404).json({ error: 'Call session not found' });
  }
  res.json(reconcileSessionRecordingState(session));
});

// List recent calls belonging strictly to this device session
app.get('/api/calls', (req: Request, res: Response) => {
  const deviceId = getRequestDeviceId(req);
  if (!deviceId) {
    return res.json([]);
  }
  const list = Array.from(sessions.values())
    .filter((s) => s.deviceId === deviceId)
    .map((s) => reconcileSessionRecordingState(s))
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  res.json(list.slice(0, 50));
});

// Initiate Call endpoint (strictly isolated per deviceId)
app.post('/api/call/initiate', async (req: Request, res: Response) => {
  try {
    const deviceId = getRequestDeviceId(req);
    if (!deviceId) {
      return res.status(400).json({ error: 'Missing device session identifier. Please reload the page.' });
    }

    const {
      to,
      introGreeting = 'Hello, thank you for answering. This is an automated verification service.',
      message,
      verificationMode = 'manual',
      holdMessage = 'Kindly hold while your information is being processed.',
      expectedCode,
      invalidMessage = 'That code is incorrect. Please re-enter your code on your keypad now, followed by the pound sign.',
      successMessage = 'Thank you. Your code has been verified successfully. Your request has been confirmed. Goodbye.',
      maxAttempts = 3,
      voice = 'Polly.Joanna',
      numDigits = 16,
      keypadActions = {},
      autoHangupOnVoicemail = false,
      recordCall = true,
      mode = 'auto', // 'live' | 'simulator' | 'auto'
      customTwilio,
    } = req.body;

    if (!to || !message) {
      return res.status(400).json({ error: 'Target phone number and voice prompt are required.' });
    }

    // Clean & validate target phone number to E.164 (+1XXXXXXXXXX)
    const digitsOnly = to.replace(/\D/g, '');
    let formattedTo = to.trim();
    if (digitsOnly.length === 10) {
      formattedTo = `+1${digitsOnly}`;
    } else if (digitsOnly.length === 11 && digitsOnly.startsWith('1')) {
      formattedTo = `+${digitsOnly}`;
    }

    const e164Regex = /^\+1[2-9]\d{9}$/;
    if (!e164Regex.test(formattedTo)) {
      return res.status(400).json({
        error: `Invalid US phone number: "${to}". Must be a valid 10-digit US number (+1 [2-9]XX-XXX-XXXX).`,
      });
    }

    // Resolve Active Carrier and Credentials STRICTLY from this device's own payload (never shared across devices)
    const carrier: 'twilio' | 'plivo' | 'telnyx' | 'signalwire' | 'fonoster' =
      req.body.carrier || req.body.carriersConfig?.activeCarrier || 'twilio';
    const carriersConfig = req.body.carriersConfig || {};

    let canUseLiveCarrier = false;
    let carrierPhone = '+18005550199';

    // Twilio (device-scoped only)
    const twilioAccountSid = carriersConfig.twilio?.accountSid || customTwilio?.accountSid || '';
    const twilioAuthToken = carriersConfig.twilio?.authToken || customTwilio?.authToken || '';
    const twilioPhone = normalizeCallerId(carriersConfig.twilio?.phoneNumber || customTwilio?.phoneNumber || '');

    // Plivo (device-scoped only)
    const plivoAuthId = carriersConfig.plivo?.authId || '';
    const plivoAuthToken = carriersConfig.plivo?.authToken || '';
    const plivoPhone = normalizeCallerId(carriersConfig.plivo?.phoneNumber || '');

    // Telnyx (device-scoped only)
    const telnyxApiKey = carriersConfig.telnyx?.apiKey || '';
    const telnyxConnectionId = carriersConfig.telnyx?.connectionId || '';
    const telnyxPhone = normalizeCallerId(carriersConfig.telnyx?.phoneNumber || '');

    // SignalWire (device-scoped only)
    const signalwireSpaceUrl = carriersConfig.signalwire?.spaceUrl || '';
    const signalwireProjectId = carriersConfig.signalwire?.projectId || '';
    const signalwireApiToken = carriersConfig.signalwire?.apiToken || '';
    const signalwirePhone = normalizeCallerId(carriersConfig.signalwire?.phoneNumber || '');

    // Fonoster (device-scoped only — trimmed cleanly)
    const fonosterProjectId = String(carriersConfig.fonoster?.projectId || '').trim();
    const fonosterAccessKeyId = String(carriersConfig.fonoster?.accessKeyId || '').trim();
    const fonosterAccessKeySecret = String(carriersConfig.fonoster?.accessKeySecret || '').trim();
    const fonosterPhone = normalizeCallerId(String(carriersConfig.fonoster?.phoneNumber || '').trim());
    const fonosterAppRef = String(carriersConfig.fonoster?.appRef || '').trim();
    const fonosterEndpoint = String(carriersConfig.fonoster?.endpoint || '').trim();

    if (carrier === 'twilio') {
      canUseLiveCarrier = Boolean(twilioAccountSid && twilioAuthToken && twilioPhone);
      carrierPhone = twilioPhone || carrierPhone;
    } else if (carrier === 'plivo') {
      canUseLiveCarrier = Boolean(plivoAuthId && plivoAuthToken && plivoPhone);
      carrierPhone = plivoPhone || carrierPhone;
    } else if (carrier === 'telnyx') {
      canUseLiveCarrier = Boolean(telnyxApiKey && telnyxConnectionId && telnyxPhone);
      carrierPhone = telnyxPhone || carrierPhone;
    } else if (carrier === 'signalwire') {
      canUseLiveCarrier = Boolean(signalwireSpaceUrl && signalwireProjectId && signalwireApiToken && signalwirePhone);
      carrierPhone = signalwirePhone || carrierPhone;
    } else if (carrier === 'fonoster') {
      canUseLiveCarrier = Boolean(fonosterProjectId && fonosterAccessKeyId && fonosterAccessKeySecret && fonosterPhone);
      carrierPhone = fonosterPhone || carrierPhone;
    }

    const useSimulator = mode === 'simulator' || (mode === 'auto' && !canUseLiveCarrier);

    if (mode === 'live' && !canUseLiveCarrier) {
      return res.status(400).json({
        error: `${carrier.toUpperCase()} credentials not configured on this device. Please supply your API keys in Carrier Settings, or select Simulator mode.`,
      });
    }

    const callId = `call_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const appBaseUrl = getPublicBaseUrl(req);
    const shouldRecord = recordCall !== false;
    const maxDigits = getEffectiveMaxDigits(numDigits);

    const newSession: CallSession = {
      id: callId,
      deviceId,
      to: formattedTo,
      from: carrierPhone,
      status: 'queued',
      autoHangupOnVoicemail: Boolean(autoHangupOnVoicemail),
      recordCall: shouldRecord,
      speechTranscripts: [],
      introGreeting: introGreeting.trim(),
      script: message.trim(),
      verificationMode: verificationMode === 'auto' ? 'auto' : 'manual',
      holdMessage: holdMessage.trim(),
      expectedCode: expectedCode ? expectedCode.trim() : undefined,
      invalidMessage: invalidMessage.trim(),
      successMessage: successMessage.trim(),
      maxAttempts: Number(maxAttempts) || 3,
      attempts: 0,
      codeStatus: 'pending',
      voice,
      inputMode: 'dtmf speech',
      numDigits: maxDigits,
      keypadActions: keypadActions || {},
      isSimulated: useSimulator,
      carrier,
      publicBaseUrl: appBaseUrl,
      createdAt: new Date().toISOString(),
      events: [],
    };

    sessions.set(callId, newSession);

    // Remember this device's last inputted spoken prompts automatically
    saveDevicePrompts(deviceId, {
      introGreeting: newSession.introGreeting,
      script: newSession.script,
      holdMessage: newSession.holdMessage,
      invalidMessage: newSession.invalidMessage,
      successMessage: newSession.successMessage,
      voice: newSession.voice,
      numDigits: newSession.numDigits,
      verificationMode: newSession.verificationMode,
      expectedCode: newSession.expectedCode,
      maxAttempts: newSession.maxAttempts,
      updatedAt: Date.now(),
    });

    addSessionEvent(newSession, {
      type: 'system',
      title: 'Call Session Created (AMD + Voice Listener + Recording Active)',
      description: `Target: ${formattedTo}. Control: ${newSession.verificationMode === 'manual' ? 'Manual Operator Verification' : 'Automatic Match'}. Max Digits: up to ${newSession.numDigits} (# submit). Carrier: ${carrier.toUpperCase()} (${useSimulator ? 'Simulator' : 'Live PSTN'})`,
      data: { to: formattedTo, voice, numDigits: newSession.numDigits, verificationMode: newSession.verificationMode, carrier, recordCall: shouldRecord },
    });

    if (useSimulator) {
      setTimeout(() => {
        const s = sessions.get(callId);
        if (s && s.status === 'queued') {
          s.status = 'initiating';
          addSessionEvent(s, {
            type: 'call-state',
            title: 'Initiating Outbound Handshake',
            description: `Connecting route to local carrier switch for ${formattedTo}...`,
          });
        }
      }, 600);

      setTimeout(() => {
        const s = sessions.get(callId);
        if (s && s.status === 'initiating') {
          s.status = 'ringing';
          addSessionEvent(s, {
            type: 'call-state',
            title: 'Ringing Recipient Phone',
            description: 'Destination terminal is ringing. Waiting for human or voicemail answer...',
          });
        }
      }, 1800);

      return res.json({
        success: true,
        callId,
        session: newSession,
        mode: 'simulator',
        message: 'Simulator call initialized and ringing. Answer or send to Voicemail on the Phone Simulator!',
      });
    }

    // LIVE PSTN CARRIER DISPATCH
    try {
      if (carrier === 'twilio') {
        saveCallCredentials(callId, {
          deviceId,
          carrier: 'twilio',
          authHeader: `Basic ${Buffer.from(`${twilioAccountSid}:${twilioAuthToken}`).toString('base64')}`,
          twilioSid: twilioAccountSid,
          twilioToken: twilioAuthToken,
        });

        const client = twilio(twilioAccountSid, twilioAuthToken);
        const outboundUrl = `${appBaseUrl}/api/twiml/outbound?callId=${encodeURIComponent(callId)}`;
        const statusCallbackUrl = `${appBaseUrl}/api/twiml/status?callId=${encodeURIComponent(callId)}`;
        const amdCallbackUrl = `${appBaseUrl}/api/twiml/amd?callId=${encodeURIComponent(callId)}`;
        const recordingCallbackUrl = `${appBaseUrl}/api/twiml/recording?callId=${encodeURIComponent(callId)}`;

        addSessionEvent(newSession, {
          type: 'system',
          title: 'Dispatching Twilio API Request',
          description: `Calling Twilio Programmable Voice with Async Voicemail Detection (AMD) & Call Recording enabled: ${outboundUrl}`,
        });

        const createParams: any = {
          to: formattedTo,
          from: twilioPhone,
          url: outboundUrl,
          timeout: 60,
          statusCallback: statusCallbackUrl,
          statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
          statusCallbackMethod: 'POST',
          machineDetection: 'Enable',
          machineDetectionTimeout: 8,
          machineDetectionSpeechThreshold: 2100,
          machineDetectionSpeechEndThreshold: 1000,
          machineDetectionSilenceTimeout: 2500,
          asyncAmd: 'true',
          asyncAmdStatusCallback: amdCallbackUrl,
          asyncAmdStatusCallbackMethod: 'POST',
        };

        if (shouldRecord) {
          createParams.record = true;
          createParams.recordingChannels = 'mono';
          createParams.trim = 'trim-silence';
          createParams.recordingStatusCallback = recordingCallbackUrl;
          createParams.recordingStatusCallbackEvent = ['in-progress', 'completed', 'absent'];
          createParams.recordingStatusCallbackMethod = 'POST';
          newSession.recordingStatus = 'recording';
        }

        const call = await client.calls.create(createParams);

        newSession.providerCallSid = call.sid;
        providerSidToCallId.set(call.sid, callId);
        persistSessionsToDisk();

        addSessionEvent(newSession, {
          type: 'call-state',
          title: 'Twilio Call Dispatched',
          description: `Twilio Call SID: ${call.sid}. Voicemail detection & full-call audio recording active.`,
          data: { callSid: call.sid, status: call.status },
        });

        return res.json({
          success: true,
          callId,
          providerCallSid: call.sid,
          session: newSession,
          mode: 'live',
          carrier: 'twilio',
          message: `Live Twilio call placed to ${formattedTo}!`,
        });
      } else if (carrier === 'plivo') {
        const plivoBasic = `Basic ${Buffer.from(`${plivoAuthId}:${plivoAuthToken}`).toString('base64')}`;
        saveCallCredentials(callId, {
          deviceId,
          carrier: 'plivo',
          authHeader: plivoBasic,
          plivoId: plivoAuthId,
          plivoToken: plivoAuthToken,
        });

        const answerUrl = `${appBaseUrl}/api/plivo/outbound?callId=${encodeURIComponent(callId)}`;
        const statusUrl = `${appBaseUrl}/api/plivo/status?callId=${encodeURIComponent(callId)}`;
        const amdUrl = `${appBaseUrl}/api/plivo/amd?callId=${encodeURIComponent(callId)}`;

        addSessionEvent(newSession, {
          type: 'system',
          title: 'Dispatching Plivo Voice API Request',
          description: `Calling Plivo endpoint with AMD & Recording active: ${answerUrl}`,
        });

        const plivoRes = await fetch(`https://api.plivo.com/v1/Account/${plivoAuthId}/Call/`, {
          method: 'POST',
          headers: {
            Authorization: plivoBasic,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: plivoPhone,
            to: formattedTo,
            answer_url: answerUrl,
            answer_method: 'POST',
            ring_timeout: 60,
            hangup_url: statusUrl,
            hangup_method: 'POST',
            machine_detection: 'true',
            machine_detection_time: 5000,
            machine_detection_url: amdUrl,
            machine_detection_method: 'POST',
          }),
        });

        const plivoData: any = await plivoRes.json();
        if (!plivoRes.ok) {
          throw new Error(plivoData.message || plivoData.error || 'Plivo API call failed');
        }

        const callSid = plivoData.request_uuid || plivoData.call_uuid || callId;
        newSession.providerCallSid = callSid;
        if (shouldRecord) newSession.recordingStatus = 'recording';
        providerSidToCallId.set(callSid, callId);
        persistSessionsToDisk();

        addSessionEvent(newSession, {
          type: 'call-state',
          title: 'Plivo Call Dispatched',
          description: `Plivo Request UUID: ${callSid}. Call queued with AMD & Recording.`,
          data: { callSid },
        });

        return res.json({
          success: true,
          callId,
          providerCallSid: callSid,
          session: newSession,
          mode: 'live',
          carrier: 'plivo',
          message: `Live Plivo call placed to ${formattedTo}!`,
        });
      } else if (carrier === 'telnyx') {
        saveCallCredentials(callId, {
          deviceId,
          carrier: 'telnyx',
          authHeader: `Bearer ${telnyxApiKey}`,
          telnyxKey: telnyxApiKey,
        });

        const texmlUrl = `${appBaseUrl}/api/telnyx/texml?callId=${encodeURIComponent(callId)}`;
        const statusUrl = `${appBaseUrl}/api/telnyx/status?callId=${encodeURIComponent(callId)}`;
        const amdUrl = `${appBaseUrl}/api/telnyx/amd?callId=${encodeURIComponent(callId)}`;
        const recUrl = `${appBaseUrl}/api/telnyx/recording?callId=${encodeURIComponent(callId)}`;

        addSessionEvent(newSession, {
          type: 'system',
          title: 'Dispatching Telnyx TeXML Call',
          description: `Calling Telnyx TeXML endpoint with AMD & Recording: ${texmlUrl}`,
        });

        const telnyxPayload: any = {
          to: formattedTo,
          from: telnyxPhone,
          url: texmlUrl,
          timeout_secs: 60,
          status_callback: statusUrl,
          connection_id: telnyxConnectionId,
          answering_machine_detection: 'detect',
          async_amd: true,
          async_amd_status_callback: amdUrl,
          async_amd_status_callback_method: 'POST',
        };

        if (shouldRecord) {
          telnyxPayload.record = 'record-from-answer';
          telnyxPayload.recording_channels = 'single';
          telnyxPayload.recording_format = 'wav';
          telnyxPayload.recording_status_callback = recUrl;
          telnyxPayload.recording_status_callback_method = 'POST';
          newSession.recordingStatus = 'recording';
        }

        const telnyxRes = await fetch('https://api.telnyx.com/v2/texml/calls', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${telnyxApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(telnyxPayload),
        });

        const telnyxData: any = await telnyxRes.json();
        if (!telnyxRes.ok) {
          throw new Error(telnyxData.errors?.[0]?.detail || telnyxData.message || 'Telnyx call failed');
        }

        const callSid = telnyxData.data?.call_control_id || telnyxData.data?.call_leg_id || callId;
        newSession.providerCallSid = callSid;
        providerSidToCallId.set(callSid, callId);
        persistSessionsToDisk();

        addSessionEvent(newSession, {
          type: 'call-state',
          title: 'Telnyx Call Dispatched',
          description: `Telnyx Call Control ID: ${callSid}.`,
          data: { callSid },
        });

        return res.json({
          success: true,
          callId,
          providerCallSid: callSid,
          session: newSession,
          mode: 'live',
          carrier: 'telnyx',
          message: `Live Telnyx call placed to ${formattedTo}!`,
        });
      } else if (carrier === 'signalwire') {
        const cleanSpace = (signalwireSpaceUrl || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
        const swBasic = `Basic ${Buffer.from(`${signalwireProjectId}:${signalwireApiToken}`).toString('base64')}`;
        saveCallCredentials(callId, {
          deviceId,
          carrier: 'signalwire',
          authHeader: swBasic,
          swSpace: cleanSpace,
          swProject: signalwireProjectId,
          swToken: signalwireApiToken,
        });

        const lamlUrl = `${appBaseUrl}/api/signalwire/laml?callId=${encodeURIComponent(callId)}`;
        const statusUrl = `${appBaseUrl}/api/signalwire/status?callId=${encodeURIComponent(callId)}`;
        const amdUrl = `${appBaseUrl}/api/signalwire/amd?callId=${encodeURIComponent(callId)}`;
        const recUrl = `${appBaseUrl}/api/signalwire/recording?callId=${encodeURIComponent(callId)}`;

        addSessionEvent(newSession, {
          type: 'system',
          title: 'Dispatching SignalWire Compatibility Call',
          description: `Calling SignalWire Space [${cleanSpace}] with AMD & Recording: ${lamlUrl}`,
        });

        const swParams: Record<string, string> = {
          To: formattedTo,
          From: signalwirePhone || '',
          Url: lamlUrl,
          Timeout: '60',
          StatusCallback: statusUrl,
          MachineDetection: 'Enable',
          MachineDetectionTimeout: '8',
          MachineDetectionSpeechThreshold: '2100',
          MachineDetectionSpeechEndThreshold: '1000',
          MachineDetectionSilenceTimeout: '2500',
          AsyncAmd: 'true',
          AsyncAmdStatusCallback: amdUrl,
          AsyncAmdStatusCallbackMethod: 'POST',
        };

        if (shouldRecord) {
          swParams.Record = 'true';
          swParams.RecordingChannels = 'mono';
          swParams.Trim = 'trim-silence';
          swParams.RecordingStatusCallback = recUrl;
          swParams.RecordingStatusCallbackEvent = 'in-progress completed absent';
          swParams.RecordingStatusCallbackMethod = 'POST';
          newSession.recordingStatus = 'recording';
        }

        const swUrl = `https://${cleanSpace}/api/laml/2010-04-01/Accounts/${signalwireProjectId}/Calls.json`;
        const swRes = await fetch(swUrl, {
          method: 'POST',
          headers: {
            Authorization: swBasic,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams(swParams).toString(),
        });

        const swData: any = await swRes.json();
        if (!swRes.ok) {
          throw new Error(swData.message || swData.error_message || 'SignalWire API call failed');
        }

        const callSid = swData.sid || callId;
        newSession.providerCallSid = callSid;
        providerSidToCallId.set(callSid, callId);
        persistSessionsToDisk();

        addSessionEvent(newSession, {
          type: 'call-state',
          title: 'SignalWire Call Dispatched',
          description: `SignalWire Call SID: ${callSid}. Status: ${swData.status || 'queued'}.`,
          data: { callSid },
        });

        return res.json({
          success: true,
          callId,
          providerCallSid: callSid,
          session: newSession,
          mode: 'live',
          carrier: 'signalwire',
          message: `Live SignalWire call placed to ${formattedTo}!`,
        });
      } else if (carrier === 'fonoster') {
        // Strictly honor the browser-entered endpoint when provided; if blank, pass this device's
        // last verified endpoint only as a soft fast-path hint so live auto-discovery still runs if stale!
        const deviceEndpointKey = `${deviceId}:${fonosterProjectId}:${fonosterAccessKeyId}`;
        const deviceVerified = deviceVerifiedFonosterEndpoints.get(deviceEndpointKey);
        const effectiveFonosterAppRef = fonosterAppRef || deviceVerified?.appRef || undefined;
        const displayTargetEndpoint = fonosterEndpoint || deviceVerified?.endpoint || undefined;

        const fonosterCreds: FonosterCredentials = {
          projectId: fonosterProjectId,
          accessKeyId: fonosterAccessKeyId,
          accessKeySecret: fonosterAccessKeySecret,
          phoneNumber: fonosterPhone,
          appRef: effectiveFonosterAppRef,
          endpoint: fonosterEndpoint || undefined,
          preferredEndpoint: !fonosterEndpoint ? deviceVerified?.endpoint : undefined,
        };

        console.log(
          '[Call Initiate] Starting live Fonoster outbound call:',
          JSON.stringify({
            callId,
            from: fonosterPhone,
            to: formattedTo,
            workspaceId: fonosterProjectId,
            browserEndpoint: fonosterEndpoint || '(auto-detect)',
            preferredHintEndpoint: !fonosterEndpoint ? (deviceVerified?.endpoint || '(none)') : '(overridden)',
            preferredAppRef: effectiveFonosterAppRef || '(auto)',
            appBaseUrl,
            recordCall: shouldRecord,
          })
        );

        addSessionEvent(newSession, {
          type: 'system',
          title: 'Dispatching Fonoster Call',
          description: displayTargetEndpoint
            ? `Connecting to Fonoster server ${displayTargetEndpoint} and sending gRPC CreateCall from ${fonosterPhone} to ${formattedTo}...`
            : `Auto-detecting Fonoster server and sending gRPC CreateCall from ${fonosterPhone} to ${formattedTo}...`,
        });

        // Pre-synthesize all spoken prompts into memory while Fonoster is dialing
        // so the greeting & custom prompt play instantly upon pickup with zero Deepgram latency!
        const firstPrompt = newSession.introGreeting.trim();
        const secondPrompt = newSession.script.trim();
        const combinedIntroPrompt = firstPrompt && secondPrompt
          ? `${/[.!?]$/.test(firstPrompt) ? firstPrompt : `${firstPrompt}.`} ${secondPrompt}`
          : firstPrompt || secondPrompt;
        void warmTtsCache(
          [
            combinedIntroPrompt,
            newSession.holdMessage,
            newSession.invalidMessage,
            newSession.successMessage,
          ],
          newSession.voice
        );
        void warmSttEngine();

        const dispatched = await dispatchFonosterOutboundCall(fonosterCreds, {
          from: fonosterPhone,
          to: formattedTo,
          callId,
          deviceId,
          appBaseUrl,
          recordCall: shouldRecord,
        });

        if (!dispatched.ref || !dispatched.ref.trim()) {
          throw new Error('Fonoster CreateCall succeeded without returning a Call Ref.');
        }

        const resolvedDispatchEndpoint = dispatched.endpoint || displayTargetEndpoint || undefined;
        if (resolvedDispatchEndpoint) {
          deviceVerifiedFonosterEndpoints.set(deviceEndpointKey, {
            endpoint: resolvedDispatchEndpoint,
            appRef: dispatched.appRef,
            source: dispatched.endpointSource || 'auto-detected',
            updatedAt: Date.now(),
          });
        }

        saveCallCredentials(callId, {
          deviceId,
          carrier: 'fonoster',
          fonosterProjectId,
          fonosterAccessKeyId,
          fonosterAccessKeySecret,
          fonosterAppRef: dispatched.appRef,
          fonosterEndpoint: resolvedDispatchEndpoint,
        });

        newSession.providerCallSid = dispatched.ref;
        newSession.status = 'initiating';
        if (shouldRecord) {
          newSession.recordingStatus = 'recording';
        }
        providerSidToCallId.set(dispatched.ref, callId);
        persistSessionsToDisk();

        addSessionEvent(newSession, {
          type: 'call-state',
          title: 'Fonoster Call Dispatched',
          description: `Fonoster Call Ref: ${dispatched.ref} via ${resolvedDispatchEndpoint || 'Fonoster'} (${dispatched.endpointSource || 'auto-detected'}, ${dispatched.transportMode}). Stream App: ${dispatched.appRef}${
            dispatched.appCreated ? ' (auto-created)' : dispatched.appUpdated ? ' (synced)' : ''
          }.`,
          data: {
            callRef: dispatched.ref,
            appRef: dispatched.appRef,
            endpoint: resolvedDispatchEndpoint,
            endpointSource: dispatched.endpointSource,
            transportMode: dispatched.transportMode,
            streamUrl: dispatched.streamUrl,
          },
        });

        // Track real-time PSTN dial status updates from Fonoster gRPC stream
        void (async () => {
          let receivedTerminalUpdate = false;
          let lastStatusSeen = '';
          let lastCauseSeen = '';
          let postAnswerWatchdogStarted = false;
          const ringTimeoutSec = dispatched.ringTimeoutSeconds || 60;

          const normalizeFonosterCdrStatus = (raw: unknown): string => {
            if (raw === undefined || raw === null) return '';
            if (typeof raw === 'number' || /^\d+$/.test(String(raw).trim())) {
              const codeMap: Record<number, string> = {
                0: 'UNKNOWN',
                1: 'NORMAL_CLEARING',
                2: 'CALL_REJECTED',
                3: 'UNALLOCATED',
                4: 'NO_USER_RESPONSE',
                5: 'NO_ROUTE_DESTINATION',
                6: 'NO_ANSWER',
                7: 'USER_BUSY',
                8: 'NOT_ACCEPTABLE_HERE',
                9: 'SERVICE_UNAVAILABLE',
                10: 'INVALID_NUMBER_FORMAT',
              };
              return codeMap[Number(raw)] || '';
            }
            return String(raw).trim().toUpperCase();
          };

          const isCdrEnded = (cdr: any): { ended: boolean; status: string } => {
            const status = normalizeFonosterCdrStatus(cdr?.status);
            const endedAtNum = Number(cdr?.endedAt);
            const ended = Boolean(
              cdr &&
                ((Number.isFinite(endedAtNum) && endedAtNum > 0) ||
                  (status && status !== 'UNKNOWN'))
            );
            return { ended, status };
          };

          const startPostAnswerWatchdog = (answeredAtMs: number) => {
            if (postAnswerWatchdogStarted) return;
            postAnswerWatchdogStarted = true;

            // Fast post-answer watchdog: Fonoster TrackCall ends at ANSWER and does NOT stream hangup events.
            // Poll Fonoster CDR (Calls.GetCall) every 650ms AND support instant on-demand checks when
            // inbound media stalls so VoiceDrop hangs up right alongside the recipient (< 1s)!
            void (async () => {
              const maxWatchMs = 10 * 60 * 1000;
              const fastInitialDelays = [750, 850, 950];
              const steadyPollMs = 650;
              const wsConnectTimeoutMs = 5200;
              let checkIndex = 0;
              let wakeNow: (() => void) | null = null;

              fonosterImmediateCdrCheckers.set(callId, () => {
                const fn = wakeNow;
                wakeNow = null;
                fn?.();
              });

              try {
                while (Date.now() - answeredAtMs < maxWatchMs) {
                  const delay =
                    checkIndex < fastInitialDelays.length
                      ? fastInitialDelays[checkIndex]
                      : steadyPollMs;
                  checkIndex += 1;
                  await new Promise<void>((resolve) => {
                    const t = setTimeout(() => {
                      wakeNow = null;
                      resolve();
                    }, delay);
                    wakeNow = () => {
                      clearTimeout(t);
                      resolve();
                    };
                  });

                  const live = getSessionById(callId);
                  if (
                    !live ||
                    ['completed', 'failed', 'busy', 'no-answer'].includes(live.status)
                  ) {
                    break;
                  }

                  const activeVoice = getActiveFonosterState(callId);
                  const cdr = await dispatched.getCallRecord(dispatched.ref);
                  const { ended: cdrEnded, status: cdrStatus } = isCdrEnded(cdr);

                  if (cdrEnded) {
                    const isNormal = cdrStatus === 'NORMAL_CLEARING';
                    stopFonosterPlayback(callId);
                    live.isRecipientSpeaking = false;
                    if (Array.isArray(live.speechTranscripts)) {
                      for (const t of live.speechTranscripts) {
                        if (t.isPartial) t.isPartial = false;
                      }
                    }
                    live.status = isNormal ? 'completed' : 'failed';
                    live.completedAt = new Date().toISOString();
                    if (typeof cdr?.duration === 'number' && cdr.duration > 0) {
                      live.duration = cdr.duration;
                    } else if (live.answeredAt) {
                      live.duration = Math.max(
                        1,
                        Math.round((Date.now() - new Date(live.answeredAt).getTime()) / 1000)
                      );
                    }
                    if (activeVoice) {
                      void hangupFonosterCall(callId);
                    }
                    persistSessionsToDisk();

                    const neverConnectedWs = !activeVoice && !live.promptsStarted;
                    const isAisPreview = /ais-(dev|pre)-.*\.run\.app/i.test(dispatched.streamUrl);
                    console.warn(
                      `[Fonoster Watchdog] Call ended on Fonoster CDR callId=${callId} ref=${dispatched.ref}:`,
                      JSON.stringify({
                        cdrStatus,
                        duration: cdr?.duration,
                        endedAt: cdr?.endedAt,
                        neverConnectedWs,
                        streamUrl: dispatched.streamUrl,
                      })
                    );

                    addSessionEvent(live, {
                      type: neverConnectedWs || !isNormal ? 'error' : 'call-state',
                      title: neverConnectedWs
                        ? 'Call Dropped Upon Pickup (Voice Stream Unreachable)'
                        : isNormal
                        ? 'Call Ended on Phone (Fonoster CDR)'
                        : `Call Terminated by Fonoster (${cdrStatus})`,
                      description: neverConnectedWs
                        ? isAisPreview
                          ? `Fonoster ended call ${dispatched.ref} (${cdrStatus || 'HANGUP'}) because AI Studio preview URLs (${dispatched.streamUrl}) require Google login cookies (HTTP 302) and block Fonoster WebSockets. Test from your deployed public server (Coolify) or set FONOSTER_STREAM_URL.`
                          : `Fonoster ended call ${dispatched.ref} (${cdrStatus || 'HANGUP'}) after pickup because AppBridge never connected to ${dispatched.streamUrl}. Verify that URL is reachable from your Fonoster server over WebSocket (valid TLS / no auth proxy / no hairpin NAT) or set FONOSTER_STREAM_URL.`
                        : `Fonoster CDR reported ${cdrStatus || 'ENDED'} (duration: ${live.duration || 0}s). Stopped active timer and audio playback.`,
                      data: {
                        callRef: dispatched.ref,
                        cdrStatus,
                        duration: cdr?.duration,
                        neverConnectedWs,
                        streamUrl: dispatched.streamUrl,
                      },
                    });
                    void finalizeCallRecording(live);
                    break;
                  }

                  if (
                    !activeVoice &&
                    !live.promptsStarted &&
                    Date.now() - answeredAtMs >= wsConnectTimeoutMs
                  ) {
                    live.status = 'failed';
                    live.completedAt = new Date().toISOString();
                    persistSessionsToDisk();
                    const isAisPreview = /ais-(dev|pre)-.*\.run\.app/i.test(dispatched.streamUrl);
                    console.error(
                      `[Fonoster Watchdog] AppBridge never connected to ${dispatched.streamUrl} within ${wsConnectTimeoutMs}ms of ANSWER for callId=${callId} ref=${dispatched.ref}`
                    );
                    addSessionEvent(live, {
                      type: 'error',
                      title: 'Fonoster Voice Stream Never Connected',
                      description: isAisPreview
                        ? `Phone answered, but AI Studio preview URLs (${dispatched.streamUrl}) require login cookies and block Fonoster WebSockets. Deploy to your public server (Coolify) or set FONOSTER_STREAM_URL so calls connect upon pickup.`
                        : `Phone answered, but Fonoster AppBridge never opened WebSocket ${dispatched.streamUrl} within ${Math.round(wsConnectTimeoutMs / 1000)}s (Fonoster hangs up after ~2.5s when unreachable). Check TLS/proxy/firewall or set FONOSTER_STREAM_URL on your server.`,
                      data: { callRef: dispatched.ref, streamUrl: dispatched.streamUrl },
                    });
                    void finalizeCallRecording(live);
                    break;
                  }
                }
              } finally {
                fonosterImmediateCdrCheckers.delete(callId);
                dispatched.close();
              }
            })();
          };

          // Resilient fallback if TrackCall closes or errors before a terminal event arrives:
          // - On clean stream_closed: poll CDR for at most 8s so VoiceDrop stops ringing promptly when the phone stopped!
          // - On stream_error: monitor CDR up to ringTimeoutSec + 8s (max 5 consecutive null CDR checks before stopping).
          const monitorRingingUntilOutcome = async (reason: string, streamErr?: any) => {
            const initialSession = getSessionById(callId);
            if (
              !initialSession ||
              !['queued', 'initiating', 'ringing'].includes(initialSession.status)
            ) {
              dispatched.close();
              return;
            }
            if (getActiveFonosterState(callId)) {
              startPostAnswerWatchdog(
                initialSession.answeredAt ? new Date(initialSession.answeredAt).getTime() : Date.now()
              );
              return;
            }

            const monitorStartedMs = Date.now();
            const callStartedMs = new Date(initialSession.createdAt).getTime();
            const isCleanClose = reason === 'stream_closed';
            const pollIntervalMs = isCleanClose ? 600 : 1000;
            const maxRingWatchMs = (ringTimeoutSec + 8) * 1000;
            const maxCleanCloseWaitMs = 8_000;
            let consecutiveNullCdrs = 0;
            let loggedStillRinging = false;

            while (
              Date.now() - callStartedMs < maxRingWatchMs &&
              (!isCleanClose || Date.now() - monitorStartedMs < maxCleanCloseWaitMs)
            ) {
              const live = getSessionById(callId);
              if (!live) {
                dispatched.close();
                return;
              }

              if (
                getActiveFonosterState(callId) ||
                ['in-progress', 'collecting-input', 'awaiting-operator'].includes(live.status)
              ) {
                startPostAnswerWatchdog(
                  live.answeredAt ? new Date(live.answeredAt).getTime() : Date.now()
                );
                return;
              }
              if (['completed', 'failed', 'busy', 'no-answer'].includes(live.status)) {
                dispatched.close();
                return;
              }

              const cdr = await dispatched.getCallRecord(dispatched.ref);
              if (!cdr) {
                consecutiveNullCdrs += 1;
              } else {
                consecutiveNullCdrs = 0;
              }
              const { ended: cdrEnded, status: cdrStatus } = isCdrEnded(cdr);

              if (cdrEnded) {
                const isBusy = cdrStatus === 'USER_BUSY';
                const isNoAnswer =
                  cdrStatus === 'NO_ANSWER' ||
                  cdrStatus === 'NO_USER_RESPONSE' ||
                  cdrStatus === 'ORIGINATOR_CANCEL' ||
                  (cdrStatus === 'NORMAL_CLEARING' && (!cdr?.duration || cdr.duration <= 0));
                const isNormalCompleted =
                  cdrStatus === 'NORMAL_CLEARING' && typeof cdr?.duration === 'number' && cdr.duration > 0;

                const mappedStatus = isBusy
                  ? 'busy'
                  : isNoAnswer
                  ? 'no-answer'
                  : isNormalCompleted
                  ? 'completed'
                  : 'failed';

                console.log(
                  `[Fonoster Ring Monitor] Resolved callId=${callId} ref=${dispatched.ref} after ${reason}:`,
                  JSON.stringify({ cdrStatus, mappedStatus, duration: cdr?.duration, lastStatusSeen })
                );

                live.status = mappedStatus;
                live.completedAt = new Date().toISOString();
                if (typeof cdr?.duration === 'number' && cdr.duration > 0) {
                  live.duration = cdr.duration;
                }
                persistSessionsToDisk();
                addSessionEvent(live, {
                  type: mappedStatus === 'failed' ? 'error' : 'call-state',
                  title:
                    mappedStatus === 'busy'
                      ? 'Line Busy (Fonoster)'
                      : mappedStatus === 'no-answer'
                      ? 'No Answer (Fonoster)'
                      : mappedStatus === 'completed'
                      ? 'Call Ended on Phone (Fonoster)'
                      : 'Fonoster Outbound Call Failed',
                  description:
                    mappedStatus === 'no-answer'
                      ? `Recipient did not answer (${cdrStatus || 'NO_ANSWER'}).`
                      : mappedStatus === 'busy'
                      ? `Recipient line busy (${cdrStatus}).`
                      : cdrStatus
                      ? `Fonoster ended call ${dispatched.ref} with status ${cdrStatus}.`
                      : `Fonoster ended call ${dispatched.ref}.`,
                  data: { callRef: dispatched.ref, cdrStatus, lastStatusSeen, lastCauseSeen },
                });
                void finalizeCallRecording(live);
                dispatched.close();
                return;
              }

              if (!isCleanClose && consecutiveNullCdrs >= 5) {
                console.warn(
                  `[Fonoster Ring Monitor] Stopping ring monitor for callId=${callId} ref=${dispatched.ref} after ${consecutiveNullCdrs} consecutive missing CDR responses.`
                );
                break;
              }

              if (!loggedStillRinging) {
                loggedStillRinging = true;
                console.warn(
                  `[Fonoster Ring Monitor] TrackCall ${reason} while callId=${callId} ref=${dispatched.ref} (lastStatus=${lastStatusSeen || 'none'}). Checking CDR briefly before ending ringing state.`
                );
              }

              await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
            }

            // Stream closed / CDR unavailable or ring window ended with no answer and no active voice stream
            const finalLive = getSessionById(callId);
            if (
              finalLive &&
              ['queued', 'initiating', 'ringing'].includes(finalLive.status) &&
              !getActiveFonosterState(callId)
            ) {
              const markNoAnswer = lastStatusSeen === 'PROGRESS' || (!isCleanClose && consecutiveNullCdrs < 5);
              finalLive.status = markNoAnswer ? 'no-answer' : 'failed';
              finalLive.completedAt = new Date().toISOString();
              persistSessionsToDisk();
              addSessionEvent(finalLive, {
                type: markNoAnswer ? 'call-state' : 'error',
                title: markNoAnswer ? 'No Answer (Fonoster)' : 'Fonoster Ring Stream Ended',
                description: streamErr?.details
                  ? `Call ended without answer (stream notice: ${streamErr.details}).`
                  : isCleanClose
                  ? markNoAnswer
                    ? 'Recipient stopped ringing without answering.'
                    : 'Fonoster tracking stream closed before the call began ringing or connected.'
                  : consecutiveNullCdrs >= 5
                  ? 'Lost contact with Fonoster call record while ringing. Stopped ringing indicator.'
                  : 'Recipient did not answer before the ring window ended.',
                data: { callRef: dispatched.ref, lastStatusSeen, lastCauseSeen, reason },
              });
              void finalizeCallRecording(finalLive);
            }
            dispatched.close();
          };

          try {
            for await (const update of dispatched.statusStream) {
              const s = getSessionById(callId);
              if (!s) break;
              const rawStatus = String(update?.status || '').toUpperCase();
              const cause = update?.hangupCause ? String(update.hangupCause) : '';
              lastStatusSeen = rawStatus || lastStatusSeen;
              lastCauseSeen = cause || lastCauseSeen;

              console.log(
                `[Fonoster TrackCall] callId=${callId} ref=${dispatched.ref} status=${rawStatus || 'UNKNOWN'} hangupCause=${cause || 'none'}`
              );

              if (rawStatus === 'TRYING') {
                if (s.status === 'queued') {
                  s.status = 'initiating';
                }
                addSessionEvent(s, {
                  type: 'call-state',
                  title: 'Fonoster Dialing PSTN Route',
                  description: `Fonoster is originating SIP INVITE to ${s.to} (Ref: ${dispatched.ref})...`,
                });
              } else if (rawStatus === 'PROGRESS') {
                if (['queued', 'initiating'].includes(s.status)) {
                  s.status = 'ringing';
                  addSessionEvent(s, {
                    type: 'call-state',
                    title: 'Ringing Recipient Phone (Fonoster)',
                    description: `Destination ${s.to} is ringing. Waiting for answer...`,
                  });
                }
              } else if (rawStatus === 'ANSWER') {
                receivedTerminalUpdate = true;
                if (['completed', 'failed', 'busy', 'no-answer'].includes(s.status)) {
                  break;
                }
                const answeredAtMs = Date.now();
                if (!['in-progress', 'collecting-input', 'awaiting-operator'].includes(s.status)) {
                  s.status = 'in-progress';
                  s.answeredAt = s.answeredAt || new Date().toISOString();
                  addSessionEvent(s, {
                    type: 'call-state',
                    title: 'Call Answered (Fonoster)',
                    description: `Recipient answered ${s.to}. Connecting voice stream (${dispatched.streamUrl})...`,
                  });
                }
                startPostAnswerWatchdog(answeredAtMs);
              } else if (rawStatus === 'BUSY') {
                receivedTerminalUpdate = true;
                s.status = 'busy';
                s.completedAt = new Date().toISOString();
                persistSessionsToDisk();
                addSessionEvent(s, {
                  type: 'call-state',
                  title: 'Line Busy (Fonoster)',
                  description: cause ? `Recipient line busy (${cause}).` : 'Recipient line is busy.',
                });
                void finalizeCallRecording(s);
                break;
              } else if (rawStatus === 'NOANSWER' || rawStatus === 'CANCEL') {
                receivedTerminalUpdate = true;
                if (!['completed', 'failed', 'busy', 'no-answer'].includes(s.status)) {
                  s.status = 'no-answer';
                  s.completedAt = new Date().toISOString();
                  persistSessionsToDisk();
                  addSessionEvent(s, {
                    type: 'call-state',
                    title: rawStatus === 'CANCEL' ? 'Call Canceled (Fonoster)' : 'No Answer (Fonoster)',
                    description: cause ? `Call ended without answer (${cause}).` : 'Recipient did not answer.',
                  });
                  void finalizeCallRecording(s);
                }
                break;
              } else if (rawStatus === 'FAILED' || rawStatus === 'ERROR') {
                receivedTerminalUpdate = true;
                if (!['completed', 'failed', 'busy', 'no-answer'].includes(s.status)) {
                  const elapsedSinceStartMs = Date.now() - new Date(s.createdAt).getTime();
                  let resolvedCause = cause;
                  if (!resolvedCause) {
                    const cdr = await dispatched.getCallRecord(dispatched.ref);
                    const normalized = normalizeFonosterCdrStatus(cdr?.status);
                    if (normalized && normalized !== 'UNKNOWN') {
                      resolvedCause = normalized;
                    }
                  }
                  const isInstantDrop = elapsedSinceStartMs < 5000;
                  const isNoAnswer =
                    rawStatus === 'ERROR' &&
                    !isInstantDrop &&
                    (!resolvedCause ||
                      resolvedCause === 'NO_ANSWER' ||
                      resolvedCause === 'NO_USER_RESPONSE');
                  const isBusy = resolvedCause === 'USER_BUSY';
                  s.status = isBusy ? 'busy' : isNoAnswer ? 'no-answer' : 'failed';
                  s.completedAt = new Date().toISOString();
                  persistSessionsToDisk();
                  addSessionEvent(s, {
                    type: isNoAnswer || isBusy ? 'call-state' : 'error',
                    title: isBusy
                      ? 'Line Busy (Fonoster)'
                      : isNoAnswer
                      ? 'No Answer (Fonoster)'
                      : isInstantDrop
                      ? 'Fonoster SIP / Trunk Rejected Immediately'
                      : 'Fonoster Call Failed',
                    description: resolvedCause
                      ? `Fonoster reported ${rawStatus} (${resolvedCause})${isInstantDrop ? ` in ${(elapsedSinceStartMs / 1000).toFixed(1)}s before phone could ring` : ''}. Check your Fonoster SIP trunk IP whitelist, egress route, Docker host IP, and Caller ID.`
                      : isNoAnswer
                      ? 'Recipient did not answer before timeout (Fonoster NOANSWER).'
                      : isInstantDrop
                      ? `Call failed immediately (${(elapsedSinceStartMs / 1000).toFixed(1)}s) before ringing. Check Fonoster SIP trunk IP whitelist, egress rule, Caller ID, or docker logs for routr/asterisk (Ref: ${dispatched.ref}).`
                      : 'Fonoster could not complete the call. Check your Fonoster trunk, routing, and caller ID.',
                    data: {
                      callRef: dispatched.ref,
                      endpoint: resolvedDispatchEndpoint,
                      rawStatus,
                      cause: resolvedCause || undefined,
                    },
                  });
                  void finalizeCallRecording(s);
                }
                break;
              }
            }

            if (!receivedTerminalUpdate) {
              await monitorRingingUntilOutcome('stream_closed');
            } else if (!postAnswerWatchdogStarted) {
              dispatched.close();
            }
          } catch (streamErr: any) {
            console.error(
              `[Fonoster TrackCall] Stream error for callId=${callId} ref=${dispatched.ref}:`,
              JSON.stringify({
                code: streamErr?.code,
                details: streamErr?.details,
                message: streamErr?.message,
                cause: streamErr?.cause ? String(streamErr.cause) : undefined,
              })
            );
            await monitorRingingUntilOutcome('stream_error', streamErr);
          }
        })();

        return res.json({
          success: true,
          callId,
          providerCallSid: dispatched.ref,
          appRef: dispatched.appRef,
          resolvedEndpoint: resolvedDispatchEndpoint,
          endpointSource: dispatched.endpointSource,
          session: newSession,
          mode: 'live',
          carrier: 'fonoster',
          message: `Live Fonoster call placed to ${formattedTo} via ${resolvedDispatchEndpoint || 'Fonoster'} (Ref: ${dispatched.ref})!`,
        });
      }
    } catch (carrierErr: any) {
      const errDetail = {
        code: carrierErr?.code,
        details: carrierErr?.details,
        message: carrierErr?.message || `Failed to initiate ${carrier} voice call.`,
        cause: carrierErr?.cause instanceof Error ? carrierErr.cause.message : carrierErr?.cause ? String(carrierErr.cause) : undefined,
      };
      console.error(`${carrier.toUpperCase()} Call Error:`, JSON.stringify(errDetail), carrierErr);
      newSession.status = 'failed';
      newSession.completedAt = new Date().toISOString();
      persistSessionsToDisk();
      addSessionEvent(newSession, {
        type: 'error',
        title: `${carrier.toUpperCase()} Carrier Dispatch Error`,
        description: errDetail.message,
        data: errDetail,
      });

      return res.status(500).json({
        error: `${carrier.toUpperCase()} call failed: ${errDetail.message}`,
        callId,
        session: newSession,
      });
    }
  } catch (error: any) {
    console.error('Call initiation error:', error);
    res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

// Helper to escape XML characters
function escapeXml(unsafe: string): string {
  if (!unsafe) return '';
  return String(unsafe).replace(/[<>&'"]/g, (c) => {
    switch (c) {
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '&': return '&amp;';
      case '\'': return '&apos;';
      case '"': return '&quot;';
      default: return c;
    }
  });
}

// Helper to find session by checking ALL candidate identifier keys across carriers + active phone fallback
function findSession(req: Request): CallSession | undefined {
  const candidates = [
    req.query?.callId,
    req.body?.CallSid,
    req.body?.ParentCallSid,
    req.body?.CallUUID,
    req.body?.RequestUUID,
    req.body?.call_control_id,
    req.body?.call_leg_id,
    req.body?.callId,
    req.body?.id,
  ]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean);

  for (const key of candidates) {
    const found = getSessionById(key);
    if (found) return found;
  }

  // Fallback: if carrier webhook omitted query params, match most recent session for recipient phone
  const rawTo = req.body?.To || req.body?.Called || req.query?.To;
  if (typeof rawTo === 'string' && rawTo.trim()) {
    const normTo = normalizeCallerId(rawTo);
    const activeByPhone = Array.from(sessions.values())
      .filter(
        (s) =>
          s.to === normTo &&
          ['queued', 'initiating', 'ringing', 'in-progress', 'collecting-input', 'awaiting-operator'].includes(
            s.status
          )
      )
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
    if (activeByPhone) return activeByPhone;

    // Secondary fallback for post-hangup status/recording callbacks arriving right after call completion
    const recentCompletedByPhone = Array.from(sessions.values())
      .filter(
        (s) =>
          s.to === normTo &&
          Date.now() - new Date(s.createdAt).getTime() < 15 * 60 * 1000
      )
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
    if (recentCompletedByPhone) return recentCompletedByPhone;
  }

  return undefined;
}

// -------------------------------------------------------------
// AMD, SPEECH TRANSCRIPTION & RECORDING HELPERS
// -------------------------------------------------------------
const VOICEMAIL_SPEECH_REGEX =
  /\b(voicemail|voice\s+mail|voice\s+message|voice\s+messaging|messaging\s+system|automated\s+voice|your\s+call\s+has\s+been\s+forwarded|call\s+has\s+been\s+forwarded|forwarded\s+to\s+(?:voice\s*mail|the\s+messaging|an\s+automated)|leave\s+(?:a|your|me\s+a)?\s*(?:brief\s+|short\s+|detailed\s+)?message|leave\s+your\s+name|leave\s+your\s+number|leave\s+your\s+details|record\s+your\s+(?:message|name)|after\s+the\s+(?:tone|beep|signal|sound)|at\s+the\s+(?:tone|beep|sound)|following\s+the\s+(?:tone|beep)|when\s+you\s+hear\s+the\s+(?:tone|beep)|no\s+one\s+is\s+available|currently\s+unavailable|temporarily\s+unavailable|cannot\s+take\s+your\s+call|can'?t\s+take\s+your\s+call|can'?t\s+come\s+to\s+the\s+phone|can'?t\s+get\s+to\s+the\s+phone|couldn'?t\s+get\s+to\s+the\s+phone|unable\s+to\s+take\s+your\s+call|unable\s+to\s+come\s+to\s+the\s+phone|away\s+from\s+(?:my|the)\s+(?:phone|desk)|not\s+(?:near|at)\s+(?:my|the)\s+(?:phone|desk)|out\s+of\s+the\s+office|office\s+is\s+(?:currently\s+)?closed|mailbox(?:\s+is\s+full)?|has\s+not\s+been\s+set\s+up|not\s+been\s+set\s+up|cannot\s+accept\s+(?:any\s+)?messages|more\s+options|finished\s+recording|you'?ve\s+reached\s+(?:the\s+)?(?:voice\s*mail|mailbox|automated)|you\s+have\s+reached\s+(?:the\s+)?(?:voice\s*mail|mailbox|automated)|subscriber\s+you\s+have\s+dialed|wireless\s+customer|mobile\s+subscriber|google\s+voice|person\s+you\s+(?:are|'re)\s+(?:trying\s+to\s+reach|calling)|number\s+you\s+(?:have\s+)?(?:dialed|reached)\s+is|hang\s+up\s+(?:or\s+press|and\s+try\s+again)|press\s+pound|re-?record|cannot\s+be\s+completed|no\s+longer\s+in\s+service|not\s+in\s+service|all\s+circuits\s+are\s+busy|switched\s+off|out\s+of\s+coverage|sorry\s+i\s+missed\s+your\s+call|sorry\s+we\s+missed\s+your\s+call|buz[oó]n\s+de\s+voz|deje\s+su\s+mensaje|despu[eé]s\s+del\s+tono|no\s+est[aá]\s+disponible|messagerie\s+vocale|laissez\s+un\s+message|apr[eè]s\s+le\s+bip)\b/i;

// Detects unambiguous AI Call Screeners (Google Call Screen, Apple Live Voicemail/Siri, Samsung Bixby),
// spam-blocker bots (Robokiller, YouMail, Nomorobo, Call Guardian), and auto-attendant IVRs.
const CALL_SCREENER_BOT_REGEX =
  /\b(google\s+assistant|screening\s+service|screening\s+(?:this|your)\s+call|screen\s+this\s+call|call\s+screen(?:er|ing)?|call\s+guardian|call\s+control|call\s+filter|call\s+blocker|spam\s+blocker|robokiller|youmail|nomorobo|bixby|siri|live\s+voicemail|automated\s+(?:assistant|screening|attendant|system|receptionist|service)|virtual\s+assistant|digital\s+assistant|ai\s+assistant|smart\s+assistant|auto\s+attendant|get\s+a\s+transcript|getting\s+a\s+transcript|live\s+transcript|transcribing\s+this\s+call|pass\s+(?:it|that|your\s+message)\s+along|please\s+state\s+your\s+name|state\s+your\s+name\s+and\s+(?:the\s+)?reason|say\s+why\s+you(?:'re|\s+are)\s+calling|name\s+and\s+(?:the\s+)?reason\s+for\s+calling|record\s+your\s+name\s+and\s+reason|prove\s+you(?:'re|\s+are)\s+(?:not\s+a\s+robot|human)|not\s+a\s+robot|to\s+(?:connect|complete)\s+your\s+call|press\s+(?:1|one|2|two|3|three|star|pound|zero)\s+(?:to|for)|for\s+(?:english|spanish)\s+press|if\s+you\s+know\s+your\s+party|dial\s+the\s+extension|menu\s+options|listen\s+carefully|your\s+call\s+is\s+important|next\s+available\s+(?:representative|agent)|thank\s+you\s+for\s+holding|please\s+hold\s+while\s+we|recorded\s+for\s+quality|training\s+purposes)\b/i;

// Spoken number-word detector for carrier default voicemails transcribed as words ("eight four seven three five zero...")
// Excludes "oh" so casual human fillers ("oh, oh okay") never count as digits.
const SPOKEN_DIGIT_WORD_REGEX =
  /\b(zero|one|two|three|four|five|six|seven|eight|nine|\d)\b/gi;

// Real live humans interrupting with interactive questions (prevents false positives on pre-greeting word-count rule)
const LIVE_HUMAN_INTERACTIVE_REGEX =
  /\b(who\s+are\s+you|what\s+company|what\s+did\s+you\s+say|can\s+you\s+repeat|repeat\s+that|wait\s+a\s+(?:minute|second|sec)|hold\s+on|don'?t\s+hang\s+up|let\s+me\s+(?:grab|get|find|check)|which\s+code|what\s+code|where\s+do\s+i\s+enter)\b/i;

// Bot / voicemail short follow-ups that MUST NEVER trigger a false "human picked up after voicemail" reversal
const BOT_FOLLOWUP_REJECTION_REGEX =
  /\b(still\s+there|are\s+you\s+(?:still\s+)?there|goodbye|good\s+bye|please\s+hold|one\s+moment|press\s+(?:1|one|2|two|pound|star)|go\s+ahead\s+and\s+(?:say|state|leave)|after\s+the|at\s+the|tone|beep|message|voicemail|mailbox|unavailable)\b/i;

const HUMAN_PICKUP_SPEECH_REGEX =
  /^(hello|hi|hey|yes|yeah|yep|yo|speaking|this\s+is\s+\w+\s+speaking|who\s+is\s+this|who'?s\s+this|who\s+is\s+calling|who'?s\s+calling|i'?m\s+here|i\s+am\s+here|i\s+got\s+it|go\s+ahead|can\s+you\s+hear\s+me|hold\s+on|one\s+second|good\s+morning|good\s+afternoon|good\s+evening)\b/i;

function countSpokenOrNumericDigits(text: string): number {
  const numericDigits = text.replace(/[^0-9]/g, '').length;
  const wordMatches = text.match(SPOKEN_DIGIT_WORD_REGEX);
  const wordDigits = wordMatches ? wordMatches.length : 0;
  return Math.max(numericDigits, wordDigits);
}

function isVoicemailGreetingSpeech(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  if (VOICEMAIL_SPEECH_REGEX.test(cleaned) || CALL_SCREENER_BOT_REGEX.test(cleaned)) return true;
  if (countSpokenOrNumericDigits(cleaned) >= 7) return true;
  const wordCount = cleaned.split(/\s+/).filter(Boolean).length;
  return wordCount >= 12 && !LIVE_HUMAN_INTERACTIVE_REGEX.test(cleaned);
}

/**
 * Instant zero-key voicemail & unambiguous AI call-screener bot classifier.
 * - After prompts start: ONLY unambiguous voicemail / bot-screener phrases can reclassify to voicemail
 *   (so live humans giving normal conversational answers are NEVER muted mid-call).
 * - Before prompts start: also catches 7+ digit carrier readouts and long single-utterance greetings.
 */
function detectInstantVoicemailSpeech(
  session: CallSession,
  text: string,
  _isFinal: boolean
): string | null {
  const cleaned = text.trim();
  if (!cleaned) return null;
  if (session.answeredBy === 'voicemail' || session.humanPickedUpAfterVoicemail) return null;
  if (session.capturedDigits || session.pendingDigits || session.lastInvalidDigits) return null;

  // Combine the last 2 utterances so phrases split across brief pauses (e.g. "Google" + "Assistant screening") match.
  const recentTexts = (session.speechTranscripts || [])
    .slice(-2)
    .map((t) => (t?.text || '').trim())
    .filter(Boolean);
  const combinedRecent =
    recentTexts.length > 0 && recentTexts[recentTexts.length - 1] === cleaned
      ? recentTexts.join(' ')
      : [...recentTexts.slice(-1), cleaned].join(' ');

  // 1A. Unambiguous AI Call Screener / Bot / Spam Blocker / IVR
  if (CALL_SCREENER_BOT_REGEX.test(cleaned) || CALL_SCREENER_BOT_REGEX.test(combinedRecent)) {
    return 'call_screener_bot';
  }

  // 1B. Unambiguous Voicemail greeting phrase
  if (VOICEMAIL_SPEECH_REGEX.test(cleaned) || VOICEMAIL_SPEECH_REGEX.test(combinedRecent)) {
    return session.carrier === 'fonoster' ? 'fonoster_speech_voicemail' : 'voicemail_greeting_speech';
  }

  // After prompts start, NEVER mute a live human based on word count or digit count heuristics!
  if (session.promptsStarted) {
    return null;
  }

  const answeredAgeMs = session.answeredAt
    ? Date.now() - new Date(session.answeredAt).getTime()
    : 0;
  if (answeredAgeMs > 8000) {
    return null;
  }

  // 2. Pre-greeting carrier digit-readout voicemail (numeric "555-123-4567" or spoken words, >= 7 digits)
  if (countSpokenOrNumericDigits(cleaned) >= 7) {
    return session.carrier === 'fonoster' ? 'fonoster_speech_number_greeting' : 'speech_number_greeting';
  }

  // 3. Pre-greeting long single-utterance announcement (>= 11 words, excluding interactive live-human questions)
  const wordCount = cleaned.split(/\s+/).filter(Boolean).length;
  const isInteractiveHuman = LIVE_HUMAN_INTERACTIVE_REGEX.test(cleaned);
  if (wordCount >= 11 && !isInteractiveHuman) {
    return session.carrier === 'fonoster' ? 'fonoster_speech_long_greeting' : 'speech_long_greeting';
  }

  return null;
}

function checkHumanPickupOnVoicemail(
  session: CallSession,
  speechText?: string,
  rawDigits?: string
): boolean {
  if (rawDigits && rawDigits.length > 0) {
    return true;
  }

  if (typeof speechText === 'string' && speechText.trim()) {
    const cleaned = speechText.trim();
    if (isVoicemailGreetingSpeech(cleaned)) {
      session.voicemailGreetingComplete = true;
      return false;
    }

    if (BOT_FOLLOWUP_REJECTION_REGEX.test(cleaned)) {
      return false;
    }

    const words = cleaned.split(/\s+/).filter(Boolean);
    if (words.length >= 1 && words.length <= 7) {
      const vmDetectedMs = session.voicemailDetectedAt
        ? Date.now() - new Date(session.voicemailDetectedAt).getTime()
        : 9999;

      if (vmDetectedMs < 2400) {
        return false;
      }

      if (HUMAN_PICKUP_SPEECH_REGEX.test(cleaned)) {
        return true;
      }
    }
  }

  return false;
}

async function redirectLiveCallToHumanStart(
  session: CallSession,
  customTwilio?: any,
  carriersConfig: any = {}
): Promise<boolean> {
  if (
    session.isSimulated ||
    session.promptsStarted ||
    ['completed', 'failed', 'busy', 'no-answer'].includes(session.status)
  ) {
    return false;
  }

  const carrier = session.carrier || 'twilio';
  const providerSid = session.providerCallSid || '';
  const appBaseUrl = getPublicBaseUrl(undefined, session.publicBaseUrl);
  const savedCreds = getCallCredentials(session.id, session.deviceId);

  session.promptsStarted = true;
  persistSessionsToDisk();

  try {
    if (carrier === 'twilio' && providerSid.startsWith('CA')) {
      const accountSid =
        carriersConfig.twilio?.accountSid ||
        customTwilio?.accountSid ||
        savedCreds?.twilioSid;
      const authToken =
        carriersConfig.twilio?.authToken ||
        customTwilio?.authToken ||
        savedCreds?.twilioToken;
      if (accountSid && authToken) {
        const client = twilio(accountSid, authToken);
        await client.calls(providerSid).update({
          url: `${appBaseUrl}/api/twiml/human-start?callId=${encodeURIComponent(session.id)}`,
          method: 'POST',
        });
        return true;
      }
    } else if (carrier === 'signalwire' && providerSid && !providerSid.startsWith('call_')) {
      const spaceUrl = carriersConfig.signalwire?.spaceUrl || savedCreds?.swSpace;
      const projectId = carriersConfig.signalwire?.projectId || savedCreds?.swProject;
      const apiToken = carriersConfig.signalwire?.apiToken || savedCreds?.swToken;
      if (spaceUrl && projectId && apiToken) {
        const cleanSpace = spaceUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');
        const r = await fetch(
          `https://${cleanSpace}/api/laml/2010-04-01/Accounts/${projectId}/Calls/${encodeURIComponent(providerSid)}.json`,
          {
            method: 'POST',
            headers: {
              Authorization: `Basic ${Buffer.from(`${projectId}:${apiToken}`).toString('base64')}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
              Url: `${appBaseUrl}/api/signalwire/human-start?callId=${encodeURIComponent(session.id)}`,
              Method: 'POST',
            }).toString(),
          }
        );
        if (r.ok) return true;
      }
    } else if (carrier === 'plivo' && providerSid && !providerSid.startsWith('call_')) {
      const plivoAuthId = carriersConfig.plivo?.authId || savedCreds?.plivoId;
      const plivoAuthToken = carriersConfig.plivo?.authToken || savedCreds?.plivoToken;
      if (plivoAuthId && plivoAuthToken) {
        const r = await fetch(
          `https://api.plivo.com/v1/Account/${plivoAuthId}/Call/${encodeURIComponent(providerSid)}/`,
          {
            method: 'POST',
            headers: {
              Authorization: `Basic ${Buffer.from(`${plivoAuthId}:${plivoAuthToken}`).toString('base64')}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              legs: 'aleg',
              aleg_url: `${appBaseUrl}/api/plivo/human-start?callId=${encodeURIComponent(session.id)}`,
              aleg_method: 'POST',
            }),
          }
        );
        if (r.ok) return true;
      }
    } else if (carrier === 'fonoster') {
      const fState = getActiveFonosterState(session.id);
      if (fState && !fState.transport.ended) {
        fState.greetStarted = true;
        session.status = 'collecting-input';
        addSessionEvent(session, {
          type: 'playback',
          title: 'Immediate Pickup Greeting Played (Fonoster)',
          description: `Live human confirmed. Playing voice greeting & prompt: "${session.introGreeting}"`,
          data: { greeting: session.introGreeting, script: session.script },
        });
        const p1 = (session.introGreeting || '').trim();
        const p2 = (session.script || '').trim();
        const spokenPrompt = p1 && p2
          ? `${/[.!?]$/.test(p1) ? p1 : `${p1}.`} ${p2}`
          : p1 || p2;
        if (spokenPrompt) {
          void sayOnFonosterCall(session.id, spokenPrompt, {
            interruptible: false,
            preempt: true,
          });
        }
        return true;
      }
    }
  } catch (err) {
    console.error('Live call human-start redirect fallback to amd-gate poll:', err);
  }

  // Allow the active 2-second amd-gate gather loop to play the greeting on its next beat
  session.promptsStarted = false;
  persistSessionsToDisk();
  return false;
}

function parseAnsweredBy(
  raw?: string,
  plivoMachine?: string
): 'human' | 'voicemail' | 'fax' | 'unknown' | undefined {
  if (plivoMachine !== undefined && String(plivoMachine).trim() !== '') {
    const m = String(plivoMachine).toLowerCase().trim();
    if (m === 'true' || m === 'machine') return 'voicemail';
    if (m === 'false' || m === 'human') return 'human';
  }
  if (!raw) return undefined;
  const v = String(raw).toLowerCase().trim();
  if (!v) return undefined;
  if (v === 'human') return 'human';
  if (
    v.startsWith('machine') ||
    v === 'voicemail' ||
    v === 'answering_machine'
  ) {
    return 'voicemail';
  }
  if (v === 'fax' || v === 'fax_machine') return 'fax';
  if (v === 'unknown' || v === 'not_sure') return 'unknown';
  return undefined;
}

async function terminateCarrierCall(
  session: CallSession,
  customTwilio?: any,
  carriersConfig: any = {}
) {
  if (session.isSimulated) return;
  try {
    const carrier = session.carrier || 'twilio';
    const providerSid = session.providerCallSid || session.id;
    const savedCreds = getCallCredentials(session.id, session.deviceId);

    if (carrier === 'twilio') {
      const accountSid =
        carriersConfig.twilio?.accountSid ||
        customTwilio?.accountSid ||
        savedCreds?.twilioSid;
      const authToken =
        carriersConfig.twilio?.authToken ||
        customTwilio?.authToken ||
        savedCreds?.twilioToken;
      if (accountSid && authToken && providerSid.startsWith('CA')) {
        const client = twilio(accountSid, authToken);
        // Stop active call recording first so Twilio flushes the audio file immediately on hangup
        await client
          .calls(providerSid)
          .recordings('Twilio.CURRENT')
          .update({ status: 'stopped' })
          .catch(() => {});
        await client.calls(providerSid).update({ status: 'completed' });
      }
    } else if (carrier === 'plivo') {
      const plivoAuthId = carriersConfig.plivo?.authId || savedCreds?.plivoId;
      const plivoAuthToken = carriersConfig.plivo?.authToken || savedCreds?.plivoToken;
      if (plivoAuthId && plivoAuthToken && !providerSid.startsWith('call_')) {
        const plivoAuth = `Basic ${Buffer.from(`${plivoAuthId}:${plivoAuthToken}`).toString('base64')}`;
        await fetch(
          `https://api.plivo.com/v1/Account/${plivoAuthId}/Call/${encodeURIComponent(providerSid)}/Record/`,
          { method: 'DELETE', headers: { Authorization: plivoAuth } }
        ).catch(() => {});
        await fetch(
          `https://api.plivo.com/v1/Account/${plivoAuthId}/Call/${encodeURIComponent(providerSid)}/`,
          {
            method: 'DELETE',
            headers: { Authorization: plivoAuth },
          }
        );
      }
    } else if (carrier === 'telnyx') {
      const telnyxApiKey = carriersConfig.telnyx?.apiKey || savedCreds?.telnyxKey;
      if (telnyxApiKey && !providerSid.startsWith('call_')) {
        await fetch(
          `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerSid)}/actions/hangup`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${telnyxApiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({}),
          }
        );
      }
    } else if (carrier === 'signalwire') {
      const spaceUrl = carriersConfig.signalwire?.spaceUrl || savedCreds?.swSpace;
      const projectId = carriersConfig.signalwire?.projectId || savedCreds?.swProject;
      const apiToken = carriersConfig.signalwire?.apiToken || savedCreds?.swToken;
      if (spaceUrl && projectId && apiToken && !providerSid.startsWith('call_')) {
        const cleanSpace = spaceUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');
        await fetch(
          `https://${cleanSpace}/api/laml/2010-04-01/Accounts/${projectId}/Calls/${encodeURIComponent(providerSid)}.json`,
          {
            method: 'POST',
            headers: {
              Authorization: `Basic ${Buffer.from(`${projectId}:${apiToken}`).toString('base64')}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({ Status: 'completed' }).toString(),
          }
        );
      }
    } else if (carrier === 'fonoster') {
      await hangupFonosterCall(session.id);
    }
  } catch (err) {
    console.error('Error terminating carrier call:', err);
  }
}

async function applyAmdResult(
  session: CallSession,
  answeredBy: 'human' | 'voicemail' | 'fax' | 'unknown',
  rawLabel: string
) {
  const prev = session.answeredBy;
  // Don't downgrade a confirmed voicemail or human to 'unknown'
  if (answeredBy === 'unknown' && (prev === 'voicemail' || prev === 'human')) {
    return;
  }
  // Never downgrade back to voicemail if a live human already picked up after voicemail
  if (answeredBy === 'voicemail' && session.humanPickedUpAfterVoicemail) {
    return;
  }

  session.answeredBy = answeredBy;
  session.amdRawResult = rawLabel;

  if (answeredBy === 'voicemail') {
    if (!session.voicemailDetectedAt) {
      session.voicemailDetectedAt = new Date().toISOString();
    }
    if (
      String(rawLabel).toLowerCase().includes('machine_end') ||
      String(rawLabel).toLowerCase().includes('beep')
    ) {
      session.voicemailGreetingComplete = true;
    }
    if (session.carrier === 'fonoster') {
      muteFonosterForVoicemail(session.id);
      session.promptsStarted = false;
      if (!session.autoHangupOnVoicemail && session.status === 'collecting-input') {
        session.status = 'in-progress';
      }
    }
  }

  if (prev !== answeredBy) {
    if (answeredBy === 'voicemail') {
      const isBotScreener = /screener|bot|talkover/i.test(rawLabel);
      addSessionEvent(session, {
        type: 'amd',
        title: isBotScreener
          ? 'Automated Bot / Call Screener Detected — Spoken Prompts Muted'
          : 'Voicemail Machine Answered — Spoken Prompts Held Silent',
        description: isBotScreener
          ? `Human-like bot or call screener detected (${rawLabel}). Stopped voice prompts immediately${session.autoHangupOnVoicemail ? ' and hanging up call.' : '; holding silent while recording.'}`
          : `Voicemail detected (${rawLabel}). Greetings are muted for voicemail; silently listening for live human pickup & recording.`,
        data: { answeredBy, rawLabel },
      });

      if (session.autoHangupOnVoicemail && !['completed', 'failed', 'busy', 'no-answer'].includes(session.status)) {
        session.status = 'no-answer';
        session.pendingDigits = undefined;
        session.activeCue = undefined;
        session.completedAt = new Date().toISOString();
        addSessionEvent(session, {
          type: 'call-state',
          title: isBotScreener ? 'Auto-Ended Call: Automated Bot Answered' : 'Auto-Ended Call: Voicemail Answered',
          description: 'Auto-hangup on voicemail/bot is enabled. Terminated outbound call automatically.',
        });
        await terminateCarrierCall(session);
        void finalizeCallRecording(session);
      }
    } else if (answeredBy === 'human') {
      addSessionEvent(session, {
        type: 'amd',
        title: session.humanPickedUpAfterVoicemail
          ? 'Live Human Picked Up Phone After Voicemail!'
          : 'Live Human Answered Confirmed',
        description: session.humanPickedUpAfterVoicemail
          ? `A live human took the handset (${rawLabel}). Starting immediate pickup greeting & code collection now!`
          : `Live human confirmed on the line (${rawLabel}). Playing greeting & recording accordingly.`,
        data: { answeredBy, rawLabel, humanPickedUpAfterVoicemail: session.humanPickedUpAfterVoicemail },
      });
    } else if (answeredBy === 'fax') {
      addSessionEvent(session, {
        type: 'amd',
        title: 'Fax Tone Detected',
        description: `Carrier AMD detected a fax machine (${rawLabel}). Holding spoken prompts silent.`,
        data: { answeredBy, rawLabel },
      });
    } else {
      persistSessionsToDisk();
      broadcastEvent(session.id, 'session-update', session);
    }
  } else {
    persistSessionsToDisk();
    broadcastEvent(session.id, 'session-update', session);
  }
}

function appendSpeechTranscript(
  session: CallSession,
  text: string,
  confidence?: number,
  contextLabel?: string,
  opts?: { utteranceId?: string; isFinal?: boolean }
) {
  const cleaned = text.trim();
  if (!cleaned) return;

  if (!Array.isArray(session.speechTranscripts)) {
    session.speechTranscripts = [];
  }

  const isPartial = opts?.isFinal === false;
  const entryId =
    opts?.utteranceId || `sp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  const nowIso = new Date().toISOString();

  const existingIdx = opts?.utteranceId
    ? session.speechTranscripts.findIndex((t) => t.id === entryId)
    : -1;

  if (existingIdx >= 0) {
    session.speechTranscripts[existingIdx] = {
      ...session.speechTranscripts[existingIdx],
      text: cleaned,
      confidence,
      isPartial,
    };
  } else {
    session.speechTranscripts.push({
      id: entryId,
      text: cleaned,
      confidence,
      timestamp: nowIso,
      isPartial,
    });
  }

  session.capturedSpeech = session.speechTranscripts.map((t) => t.text).join(' | ');
  if (confidence !== undefined && !Number.isNaN(confidence)) {
    session.confidence = confidence;
  }

  const confSuffix =
    confidence !== undefined && !Number.isNaN(confidence)
      ? ` (Confidence: ${Math.round(confidence * 100)}%)`
      : '';
  const liveTag = isPartial ? ' • Live' : '';
  const eventId = `evt_${entryId}`;
  const eventTitle = `Caller Spoke${contextLabel ? ` (${contextLabel}${liveTag})` : isPartial ? ' (Live)' : ''}: "${cleaned}"`;
  const eventDesc = isPartial
    ? 'Streaming live words as recipient speaks...'
    : `Live voice recognition captured spoken audio${confSuffix}.`;

  const existingEvtIdx = opts?.utteranceId
    ? session.events.findIndex((e) => e.id === eventId)
    : -1;

  if (existingEvtIdx >= 0) {
    session.events[existingEvtIdx] = {
      ...session.events[existingEvtIdx],
      title: eventTitle,
      description: eventDesc,
      data: { speech: cleaned, confidence, isPartial },
    };
    if (!isPartial) {
      persistSessionsToDisk();
    }
    broadcastEvent(session.id, 'session-update', session);
  } else if (isPartial) {
    // Push live speech row without hitting disk on every partial tick for ultra-low latency
    session.events.push({
      id: eventId,
      timestamp: nowIso,
      type: 'speech',
      title: eventTitle,
      description: eventDesc,
      data: { speech: cleaned, confidence, isPartial: true },
    });
    broadcastEvent(session.id, 'session-update', session);
  } else {
    addSessionEvent(session, {
      type: 'speech',
      title: eventTitle,
      description: eventDesc,
      data: { speech: cleaned, confidence, isPartial: false },
    });
  }

  // Check voicemail / bot detection; once prompts started, detectInstantVoicemailSpeech only accepts
  // unambiguous voicemail or call-screener phrases (never word/digit count heuristics).
  if (!isPartial && isVoicemailGreetingSpeech(cleaned)) {
    session.voicemailGreetingComplete = true;
  }
  if (!session.humanPickedUpAfterVoicemail && session.answeredBy !== 'voicemail') {
    const vmReason = detectInstantVoicemailSpeech(session, cleaned, !isPartial);
    if (vmReason) {
      void applyAmdResult(session, 'voicemail', vmReason);
    }
  }
}

function findCachedRecordingPath(callId: string): { filePath: string; mimeType: string } | null {
  const candidates: Array<{ ext: string; mime: string }> = [
    { ext: 'mp3', mime: 'audio/mpeg' },
    { ext: 'webm', mime: 'audio/webm' },
    { ext: 'wav', mime: 'audio/wav' },
    { ext: 'ogg', mime: 'audio/ogg' },
    { ext: 'mp4', mime: 'audio/mp4' },
  ];
  const safeId = callId.replace(/[^a-zA-Z0-9_-]/g, '');
  for (const c of candidates) {
    const p = path.join(RECORDINGS_DIR, `${safeId}.${c.ext}`);
    if (fs.existsSync(p) && fs.statSync(p).size > 0) {
      return { filePath: p, mimeType: c.mime };
    }
  }
  return null;
}

function buildRecordingCandidateUrls(rawUrl: string, carrier?: string): string[] {
  const trimmed = rawUrl.trim();
  if (carrier === 'twilio' || carrier === 'signalwire') {
    const base = trimmed.replace(/\.(json|xml|mp3|wav)(\?.*)?$/i, '');
    // Prefer lossless 16-bit PCM .wav first (available immediately on hangup & highest source fidelity for ffmpeg!)
    const wavUrl =
      carrier === 'twilio' ? `${base}.wav?RequestedChannels=1` : `${base}.wav`;
    const mp3Url =
      carrier === 'twilio' ? `${base}.mp3?RequestedChannels=1` : `${base}.mp3`;
    return [wavUrl, mp3Url];
  }
  return [trimmed];
}

function resolveCarrierAuthHeader(session: CallSession): string | undefined {
  const saved = getCallCredentials(session.id, session.deviceId);
  return saved?.authHeader;
}

// Transcode raw carrier WAV/WebM/MP3 into compact (~180-200 KB/min), 24kHz wideband voice-enhanced MP3
async function transcodeToCompactHdMp3(
  rawBuffer: Buffer,
  inputExt: string,
  outMp3Path: string
): Promise<{ ok: boolean; durationSec?: number }> {
  const tmpInput = `${outMp3Path}.tmp_${Date.now()}.${inputExt}`;
  const tmpOutput = `${outMp3Path}.out_${Date.now()}.mp3`;
  try {
    fs.writeFileSync(tmpInput, rawBuffer);
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        tmpInput,
        '-vn',
        '-af',
        'highpass=f=85,lowpass=f=7600,equalizer=f=2600:t=q:w=1.2:g=2.0,dynaudnorm=f=200:g=15:m=8,silenceremove=start_periods=1:start_silence=0.35:start_threshold=-55dB',
        '-ar',
        '24000',
        '-ac',
        '1',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '48k',
        tmpOutput,
      ],
      { timeout: 20000 }
    );

    if (fs.existsSync(tmpOutput) && fs.statSync(tmpOutput).size > 0) {
      fs.renameSync(tmpOutput, outMp3Path);
      const bytes = fs.statSync(outMp3Path).size;
      // 48 kbps = 6000 bytes/sec
      const estDuration = Math.max(1, Math.round(bytes / 6000));
      return { ok: true, durationSec: estDuration };
    }
    return { ok: false };
  } catch (err) {
    console.error('ffmpeg HD voice compression fallback:', err);
    return { ok: false };
  } finally {
    try {
      if (fs.existsSync(tmpInput)) fs.unlinkSync(tmpInput);
      if (fs.existsSync(tmpOutput)) fs.unlinkSync(tmpOutput);
    } catch {
      // Ignore cleanup errors
    }
  }
}

const inFlightDownloads = new Map<string, Promise<string | null>>();
const inFlightFinalizers = new Map<string, Promise<void>>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function markRecordingCompleted(
  session: CallSession,
  filePath: string,
  ext: string,
  durationHint?: number
) {
  const stat = fs.statSync(filePath);
  // Remove any older non-matching extension files for the same callId so findCachedRecordingPath picks the new HD mp3
  const safeId = session.id.replace(/[^a-zA-Z0-9_-]/g, '');
  for (const otherExt of ['wav', 'webm', 'ogg', 'mp4', 'mp3']) {
    if (otherExt !== ext) {
      const stale = path.join(RECORDINGS_DIR, `${safeId}.${otherExt}`);
      if (fs.existsSync(stale)) {
        try {
          fs.unlinkSync(stale);
        } catch {}
      }
    }
  }

  session.localRecordingExt = ext;
  session.recordingSizeBytes = stat.size;
  if (durationHint && (!session.recordingDuration || session.recordingDuration <= 0)) {
    session.recordingDuration = durationHint;
  }
  session.recordingStatus = 'completed';
  session.recordingUrl = `/api/calls/${encodeURIComponent(session.id)}/recording?v=${stat.size}`;

  const alreadyLogged = session.events.some((e) => e.type === 'recording');
  if (!alreadyLogged) {
    const kb = Math.max(1, Math.round(stat.size / 1024));
    addSessionEvent(session, {
      type: 'recording',
      title: `HD Call Recording Ready (${kb} KB)`,
      description: `High-clarity 24kHz voice recording saved${
        session.recordingDuration ? ` (${session.recordingDuration}s, ${kb} KB)` : ` (${kb} KB)`
      }. Ready for instant playback.`,
      data: {
        recordingUrl: session.recordingUrl,
        duration: session.recordingDuration,
        sizeBytes: stat.size,
      },
    });
  } else {
    persistSessionsToDisk();
    broadcastEvent(session.id, 'session-update', session);
  }
}

async function downloadAndCacheRecording(session: CallSession, rawUrl: string): Promise<string | null> {
  if (inFlightDownloads.has(session.id)) {
    return inFlightDownloads.get(session.id)!;
  }

  const job = (async (): Promise<string | null> => {
    try {
      const candidateUrls = buildRecordingCandidateUrls(rawUrl, session.carrier);
      const authHeader = resolveCarrierAuthHeader(session);
      const retryDelays = [0, 450, 1000, 1800];

      let downloadedBuf: Buffer | null = null;
      let contentType = '';

      for (const delay of retryDelays) {
        if (delay > 0) await sleep(delay);

        for (const downloadUrl of candidateUrls) {
          const headers: Record<string, string> = {};
          if (
            authHeader &&
            (downloadUrl.includes('twilio.com') ||
              downloadUrl.includes('signalwire.com') ||
              downloadUrl.includes('plivo.com'))
          ) {
            headers.Authorization = authHeader;
          }

          try {
            const res = await fetch(downloadUrl, { headers });
            if (res.ok) {
              const arrayBuf = await res.arrayBuffer();
              if (arrayBuf.byteLength > 128) {
                downloadedBuf = Buffer.from(arrayBuf);
                contentType = (res.headers.get('content-type') || '').toLowerCase();
                break;
              }
            }
          } catch {
            // Try next candidate or retry tick
          }
        }

        if (downloadedBuf) break;
      }

      if (!downloadedBuf) {
        console.error(`Recording download exhausted retries for ${session.id}`);
        return null;
      }

      const rawExt = contentType.includes('wav')
        ? 'wav'
        : contentType.includes('webm')
        ? 'webm'
        : contentType.includes('ogg')
        ? 'ogg'
        : 'mp3';

      const safeId = session.id.replace(/[^a-zA-Z0-9_-]/g, '');
      const mp3OutPath = path.join(RECORDINGS_DIR, `${safeId}.mp3`);

      const transcoded = await transcodeToCompactHdMp3(downloadedBuf, rawExt, mp3OutPath);
      if (transcoded.ok) {
        markRecordingCompleted(session, mp3OutPath, 'mp3', transcoded.durationSec);
        return mp3OutPath;
      }

      // Fallback: save raw buffer directly if ffmpeg failed
      const fallbackPath = path.join(RECORDINGS_DIR, `${safeId}.${rawExt}`);
      fs.writeFileSync(fallbackPath, downloadedBuf);
      markRecordingCompleted(session, fallbackPath, rawExt);
      return fallbackPath;
    } catch (err) {
      console.error('Error caching carrier recording:', err);
      return null;
    } finally {
      inFlightDownloads.delete(session.id);
    }
  })();

  inFlightDownloads.set(session.id, job);
  return job;
}

// Actively stops/fetches/finalizes call recording immediately upon call completion so UI never hangs on 'Recording...'
async function finalizeCallRecording(
  session: CallSession,
  customTwilio?: any,
  carriersConfig: any = {}
): Promise<void> {
  if (session.recordCall === false) {
    if (session.recordingStatus === 'recording') {
      session.recordingStatus = undefined;
      persistSessionsToDisk();
      broadcastEvent(session.id, 'session-update', session);
    }
    return;
  }

  // Already cached and finalized
  const existing = findCachedRecordingPath(session.id);
  if (existing) {
    const ext = path.extname(existing.filePath).replace('.', '') || 'mp3';
    markRecordingCompleted(session, existing.filePath, ext, session.recordingDuration);
    return;
  }

  // Local dual-leg HD recorder is already transcoding in background (~150ms)
  if (inFlightLocalRecordings.has(session.id)) {
    return;
  }

  if (inFlightFinalizers.has(session.id)) {
    return inFlightFinalizers.get(session.id)!;
  }

  const task = (async () => {
    try {
      // 1. SIMULATOR CALLS: Wait briefly for browser auto-upload, then clear if none (e.g. declined before answer)
      if (session.isSimulated) {
        for (const waitMs of [200, 500, 900, 1400]) {
          await sleep(waitMs);
          const simCached = findCachedRecordingPath(session.id);
          if (simCached) {
            const ext = path.extname(simCached.filePath).replace('.', '') || 'mp3';
            markRecordingCompleted(session, simCached.filePath, ext, session.recordingDuration);
            return;
          }
        }
        if (session.recordingStatus === 'recording' && !session.recordingUrl) {
          session.recordingStatus = undefined;
          persistSessionsToDisk();
          broadcastEvent(session.id, 'session-update', session);
        }
        return;
      }

      // 2. LIVE CARRIER CALLS: Actively poll carrier REST API right after call ends
      const carrier = session.carrier || 'twilio';
      const providerSid = session.providerCallSid || '';
      const savedCreds = getCallCredentials(session.id, session.deviceId);

      const wasNeverAnswered =
        ['busy', 'no-answer', 'failed'].includes(session.status) &&
        !session.answeredBy &&
        (!session.duration || session.duration === 0);

      const pollDelays = wasNeverAnswered
        ? [350]
        : [150, 600, 1200, 2200, 3500, 5200];

      for (const delayMs of pollDelays) {
        await sleep(delayMs);

        const nowCached = findCachedRecordingPath(session.id);
        if (nowCached) {
          const ext = path.extname(nowCached.filePath).replace('.', '') || 'mp3';
          markRecordingCompleted(session, nowCached.filePath, ext, session.recordingDuration);
          return;
        }

        if (session.providerRecordingUrl) {
          const saved = await downloadAndCacheRecording(session, session.providerRecordingUrl);
          if (saved) return;
        }

        if (carrier === 'twilio' && providerSid.startsWith('CA')) {
          const sid =
            carriersConfig.twilio?.accountSid ||
            customTwilio?.accountSid ||
            savedCreds?.twilioSid;
          const token =
            carriersConfig.twilio?.authToken ||
            customTwilio?.authToken ||
            savedCreds?.twilioToken;

          if (sid && token) {
            try {
              const client = twilio(sid, token);
              const list = await client.recordings.list({ callSid: providerSid, limit: 5 });
              if (list.length > 0) {
                const rec = list[0];
                session.recordingSid = rec.sid;
                if (rec.duration && rec.duration !== '-1') {
                  const parsedDur = parseInt(rec.duration, 10);
                  if (!Number.isNaN(parsedDur) && parsedDur > 0) {
                    session.recordingDuration = parsedDur;
                  }
                }

                if ((rec.status as string) === 'in-progress') {
                  await client
                    .calls(providerSid)
                    .recordings(rec.sid)
                    .update({ status: 'stopped' })
                    .catch(() => {});
                  continue;
                }

                if ((rec.status as string) === 'completed') {
                  const wavUrl = `https://api.twilio.com/2010-04-01/Accounts/${sid}/Recordings/${rec.sid}.wav?RequestedChannels=1`;
                  session.providerRecordingUrl = wavUrl;
                  const saved = await downloadAndCacheRecording(session, wavUrl);
                  if (saved) return;
                }
              }
            } catch (err) {
              console.error('Twilio active recording poll error:', err);
            }
          }
        } else if (carrier === 'signalwire' && providerSid && !providerSid.startsWith('call_')) {
          const spaceUrl = carriersConfig.signalwire?.spaceUrl || savedCreds?.swSpace;
          const projectId = carriersConfig.signalwire?.projectId || savedCreds?.swProject;
          const apiToken = carriersConfig.signalwire?.apiToken || savedCreds?.swToken;
          if (spaceUrl && projectId && apiToken) {
            try {
              const cleanSpace = spaceUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');
              const swAuth = `Basic ${Buffer.from(`${projectId}:${apiToken}`).toString('base64')}`;
              const r = await fetch(
                `https://${cleanSpace}/api/laml/2010-04-01/Accounts/${projectId}/Calls/${encodeURIComponent(providerSid)}/Recordings.json`,
                { headers: { Authorization: swAuth } }
              );
              if (r.ok) {
                const data: any = await r.json();
                const rec = data?.recordings?.[0];
                if (rec?.sid && (!rec.status || rec.status === 'completed')) {
                  const wavUrl = `https://${cleanSpace}/api/laml/2010-04-01/Accounts/${projectId}/Recordings/${rec.sid}.wav`;
                  session.providerRecordingUrl = wavUrl;
                  const saved = await downloadAndCacheRecording(session, wavUrl);
                  if (saved) return;
                }
              }
            } catch {}
          }
        } else if (carrier === 'plivo' && providerSid && !providerSid.startsWith('call_')) {
          const plivoId = carriersConfig.plivo?.authId || savedCreds?.plivoId;
          const plivoToken = carriersConfig.plivo?.authToken || savedCreds?.plivoToken;
          if (plivoId && plivoToken) {
            try {
              const plivoAuth = `Basic ${Buffer.from(`${plivoId}:${plivoToken}`).toString('base64')}`;
              const r = await fetch(
                `https://api.plivo.com/v1/Account/${plivoId}/Recording/?call_uuid=${encodeURIComponent(providerSid)}&limit=5`,
                { headers: { Authorization: plivoAuth } }
              );
              if (r.ok) {
                const data: any = await r.json();
                const rec = data?.objects?.[0];
                if (rec?.recording_url) {
                  session.providerRecordingUrl = rec.recording_url;
                  if (rec.recording_duration_ms) {
                    session.recordingDuration = Math.max(1, Math.round(Number(rec.recording_duration_ms) / 1000));
                  }
                  const saved = await downloadAndCacheRecording(session, rec.recording_url);
                  if (saved) return;
                }
              }
            } catch {}
          }
        } else if (carrier === 'fonoster' && providerSid && !providerSid.startsWith('call_')) {
          const projectId = carriersConfig.fonoster?.projectId || savedCreds?.fonosterProjectId;
          const accessKeyId = carriersConfig.fonoster?.accessKeyId || savedCreds?.fonosterAccessKeyId;
          const accessKeySecret =
            carriersConfig.fonoster?.accessKeySecret || savedCreds?.fonosterAccessKeySecret;
          const endpoint = carriersConfig.fonoster?.endpoint || savedCreds?.fonosterEndpoint;
          if (projectId && accessKeyId && accessKeySecret) {
            try {
              const rec = await fetchFonosterRecording(
                { projectId, accessKeyId, accessKeySecret, endpoint },
                providerSid,
                session.publicBaseUrl
              );
              if (rec?.buffer && rec.buffer.byteLength > 128) {
                const rawExt = rec.contentType.includes('wav')
                  ? 'wav'
                  : rec.contentType.includes('ogg')
                  ? 'ogg'
                  : 'mp3';
                const safeId = session.id.replace(/[^a-zA-Z0-9_-]/g, '');
                const mp3OutPath = path.join(RECORDINGS_DIR, `${safeId}.mp3`);
                const transcoded = await transcodeToCompactHdMp3(rec.buffer, rawExt, mp3OutPath);
                if (transcoded.ok) {
                  markRecordingCompleted(session, mp3OutPath, 'mp3', transcoded.durationSec);
                  return;
                }
                const fallbackPath = path.join(RECORDINGS_DIR, `${safeId}.${rawExt}`);
                fs.writeFileSync(fallbackPath, rec.buffer);
                markRecordingCompleted(session, fallbackPath, rawExt);
                return;
              }
            } catch {}
          }
        }
      }

      // If no recording exists after polling completed (and no local transcode is still finishing), clear stuck 'recording' badge!
      if (
        !findCachedRecordingPath(session.id) &&
        !inFlightLocalRecordings.has(session.id) &&
        session.recordingStatus === 'recording'
      ) {
        session.recordingStatus = undefined;
        persistSessionsToDisk();
        broadcastEvent(session.id, 'session-update', session);
      }
    } finally {
      inFlightFinalizers.delete(session.id);
    }
  })();

  inFlightFinalizers.set(session.id, task);
  return task;
}

// -------------------------------------------------------------
// UNIFIED VOICE XML WEBHOOKS (Twilio TwiML, Telnyx TeXML, SignalWire LAML, Fonoster)
// -------------------------------------------------------------
const XML_OUTBOUND_ROUTES = [
  '/api/twiml/outbound',
  '/api/telnyx/texml',
  '/api/telnyx/outbound',
  '/api/signalwire/laml',
  '/api/signalwire/outbound',
  '/api/fonoster/webhook',
  '/api/fonoster/outbound',
];

const XML_AMD_GATE_ROUTES = [
  '/api/twiml/amd-gate',
  '/api/telnyx/amd-gate',
  '/api/signalwire/amd-gate',
  '/api/fonoster/amd-gate',
];

const XML_HUMAN_START_ROUTES = [
  '/api/twiml/human-start',
  '/api/telnyx/human-start',
  '/api/signalwire/human-start',
  '/api/fonoster/human-start',
];

const XML_GATHER_ROUTES = [
  '/api/twiml/gather',
  '/api/telnyx/gather',
  '/api/signalwire/gather',
  '/api/fonoster/gather',
];

const XML_WAIT_ROUTES = [
  '/api/twiml/wait-operator',
  '/api/telnyx/wait-operator',
  '/api/signalwire/wait-operator',
  '/api/fonoster/wait-operator',
];

const XML_CUE_GATHER_ROUTES = [
  '/api/twiml/cue-gather',
  '/api/telnyx/cue-gather',
  '/api/signalwire/cue-gather',
  '/api/fonoster/cue-gather',
];

const XML_STATUS_ROUTES = [
  '/api/twiml/status',
  '/api/telnyx/status',
  '/api/signalwire/status',
  '/api/fonoster/status',
];

const XML_AMD_ROUTES = [
  '/api/twiml/amd',
  '/api/telnyx/amd',
  '/api/signalwire/amd',
  '/api/fonoster/amd',
  '/api/plivo/amd',
];

const XML_RECORDING_ROUTES = [
  '/api/twiml/recording',
  '/api/telnyx/recording',
  '/api/signalwire/recording',
  '/api/fonoster/recording',
  '/api/plivo/recording',
];

// Helper: Populate TwiML that plays Immediate Pickup Greeting + Code Gather ONLY to a confirmed Live Human
function populateHumanGreetingTwiml(
  twiml: twilio.twiml.VoiceResponse,
  session: CallSession,
  gatherActionUrl: string
) {
  const maxDigits = getEffectiveMaxDigits(session.numDigits);
  session.promptsStarted = true;
  session.status = 'collecting-input';

  const alreadyPlayedGreeting = session.events.some(
    (e) => e.type === 'playback' && e.title === 'Immediate Pickup Greeting Played'
  );
  if (!alreadyPlayedGreeting) {
    addSessionEvent(session, {
      type: 'playback',
      title: 'Immediate Pickup Greeting Played',
      description: `Playing synthetic voice to Live Human (${session.voice}): "${session.introGreeting}"`,
      data: { greeting: session.introGreeting, voice: session.voice },
    });

    addSessionEvent(session, {
      type: 'gather',
      title: `Prompting Live Human for Code (Up to ${maxDigits} Digits, # to Submit)`,
      description: `Playing code prompt & listening for up to ${maxDigits} digits (or # key) + live voice.`,
    });
  } else {
    persistSessionsToDisk();
    broadcastEvent(session.id, 'session-update', session);
  }

  // Speak BOTH initial custom prompts (Prompt 1: introGreeting, Prompt 2: script)
  // outside <Gather input="dtmf speech"> so recipient speech NEVER triggers barge-in
  // and interrupts either of the first 2 custom prompts!
  if (session.introGreeting?.trim()) {
    twiml.say({ voice: session.voice as any }, session.introGreeting);
  }
  if (session.script?.trim()) {
    twiml.say({ voice: session.voice as any }, session.script);
  }

  const gather = twiml.gather({
    action: gatherActionUrl,
    method: 'POST',
    input: ['dtmf', 'speech'],
    speechTimeout: 'auto',
    numDigits: maxDigits,
    finishOnKey: '#',
    timeout: 25,
  });
  gather.pause({ length: 1 });

  const gatherSecondChance = twiml.gather({
    action: gatherActionUrl,
    method: 'POST',
    input: ['dtmf', 'speech'],
    speechTimeout: 'auto',
    numDigits: maxDigits,
    finishOnKey: '#',
    timeout: 20,
  });
  gatherSecondChance.say(
    { voice: session.voice as any },
    `We have not received your entry yet. ${session.script}`
  );

  twiml.say({ voice: session.voice as any }, 'We did not receive your code. Thank you for your time. Goodbye.');
  twiml.hangup();
}

// Helper: Silent Voice/DTMF Listener (ZERO spoken prompts! Starts at call start & continues silently during Voicemail)
function populateSilentListenTwiml(
  twiml: twilio.twiml.VoiceResponse,
  session: CallSession,
  amdGateUrl: string,
  pauseSec: number
) {
  const maxDigits = getEffectiveMaxDigits(session.numDigits);
  const silentGather = twiml.gather({
    action: amdGateUrl,
    method: 'POST',
    input: ['dtmf', 'speech'],
    speechTimeout: 'auto',
    numDigits: maxDigits,
    finishOnKey: '#',
    timeout: pauseSec,
  });
  silentGather.pause({ length: pauseSec });
  twiml.redirect({ method: 'POST' }, amdGateUrl);
}

// 1. XML Outbound Webhook - Call Connected (Listening for Voice/DTMF + Recording Starts Immediately at t=0s!)
//    CRITICAL RULE: NEVER play greeting or prompts to a Voicemail Machine! Only speak once a Live Human is confirmed.
app.all(XML_OUTBOUND_ROUTES, (req: Request, res: Response) => {
  const session = findSession(req);
  const twiml = new twilio.twiml.VoiceResponse();

  if (!session) {
    twiml.say({ voice: 'Polly.Joanna' }, 'Welcome to VoiceDrop Interactive. Session could not be found.');
    twiml.hangup();
    res.type('text/xml');
    return res.send(twiml.toString());
  }

  const incomingSid = req.body?.CallSid || req.body?.call_control_id;
  if (typeof incomingSid === 'string' && incomingSid.trim() && !session.providerCallSid) {
    session.providerCallSid = incomingSid.trim();
    providerSidToCallId.set(incomingSid.trim(), session.id);
  }

  if (!session.answeredAt) {
    session.answeredAt = new Date().toISOString();
  }
  session.status = 'in-progress';

  const rawAnsweredBy = req.body?.AnsweredBy || req.query?.AnsweredBy;
  const parsedAmd = parseAnsweredBy(rawAnsweredBy);
  if (parsedAmd) {
    void applyAmdResult(session, parsedAmd, String(rawAnsweredBy));
    if (parsedAmd === 'voicemail' && session.autoHangupOnVoicemail) {
      twiml.hangup();
      void finalizeCallRecording(session);
      res.type('text/xml');
      return res.send(twiml.toString());
    }
  }

  const appBaseUrl = getPublicBaseUrl(req, session.publicBaseUrl);
  const matchedGatherBase =
    XML_GATHER_ROUTES.find((r) => req.path.includes(r.split('/')[2])) || '/api/twiml/gather';
  const matchedGateBase =
    XML_AMD_GATE_ROUTES.find((r) => req.path.includes(r.split('/')[2])) || '/api/twiml/amd-gate';
  const gatherActionUrl = `${appBaseUrl}${matchedGatherBase}?callId=${encodeURIComponent(session.id)}`;
  const amdGateUrl = `${appBaseUrl}${matchedGateBase}?callId=${encodeURIComponent(session.id)}`;

  addSessionEvent(session, {
    type: 'call-state',
    title: 'Call Connected — Listening for Voice/DTMF & Recording Active',
    description:
      session.answeredBy === 'human'
        ? `Live human confirmed on ${session.to}. Playing immediate pickup greeting.`
        : session.answeredBy === 'voicemail'
        ? `Voicemail machine answered on ${session.to}. Holding spoken prompts silent — listening in case a human picks up.`
        : `Listening for voice & keypad from start of call while verifying Live Human vs. Voicemail.`,
  });

  // Only speak immediately if carrier ALREADY confirmed Live Human synchronously
  if (session.answeredBy === 'human') {
    populateHumanGreetingTwiml(twiml, session, gatherActionUrl);
  } else {
    session.status = 'collecting-input';
    persistSessionsToDisk();
    const waitSec = session.answeredBy === 'voicemail' ? 5 : 2;
    populateSilentListenTwiml(twiml, session, amdGateUrl, waitSec);
  }

  res.type('text/xml');
  res.send(twiml.toString());
});

// 1a. Silent AMD & Post-Voicemail Human-Pickup Gate (Listens for Voice/DTMF from t=0s; starts greeting ONLY for Live Human!)
app.all(XML_AMD_GATE_ROUTES, async (req: Request, res: Response) => {
  const session = findSession(req);
  const twiml = new twilio.twiml.VoiceResponse();

  if (!session) {
    twiml.hangup();
    res.type('text/xml');
    return res.send(twiml.toString());
  }

  const appBaseUrl = getPublicBaseUrl(req, session.publicBaseUrl);
  const matchedGatherBase =
    XML_GATHER_ROUTES.find((r) => req.path.includes(r.split('/')[2])) || '/api/twiml/gather';
  const matchedGateBase =
    XML_AMD_GATE_ROUTES.find((r) => req.path.includes(r.split('/')[2])) || '/api/twiml/amd-gate';
  const gatherActionUrl = `${appBaseUrl}${matchedGatherBase}?callId=${encodeURIComponent(session.id)}`;
  const amdGateUrl = `${appBaseUrl}${matchedGateBase}?callId=${encodeURIComponent(session.id)}`;

  const rawDigitsParam = req.body.Digits ?? req.query.Digits;
  const rawDigits = rawDigitsParam ? String(rawDigitsParam).replace(/\D/g, '') : '';
  const finishedViaPound =
    req.body?.FinishedOnKey === '#' ||
    req.query?.FinishedOnKey === '#' ||
    String(rawDigitsParam || '').includes('#');
  const speechParam = req.body.SpeechResult || req.body.Speech || req.query.SpeechResult;
  const confidenceParam = req.body.Confidence ? parseFloat(req.body.Confidence) : undefined;
  const maxDigits = getEffectiveMaxDigits(session.numDigits);

  if (typeof speechParam === 'string' && speechParam.trim()) {
    appendSpeechTranscript(
      session,
      speechParam,
      confidenceParam,
      session.answeredBy === 'voicemail' ? 'Voicemail Screening' : 'Pickup'
    );
  }

  // Forward straight to gather if recipient hit # after digits, reached maxDigits, or typed while prompts already started
  if (
    rawDigits.length >= maxDigits ||
    (finishedViaPound && rawDigits.length >= 1) ||
    (rawDigits.length >= 1 && session.promptsStarted)
  ) {
    if (session.answeredBy === 'voicemail') {
      session.humanPickedUpAfterVoicemail = true;
    }
    await applyAmdResult(session, 'human', finishedViaPound ? 'keypad_pound_submit' : 'keypad_code_entry');
    session.promptsStarted = true;
    const poundSuffix = finishedViaPound ? '&FinishedOnKey=%23' : '';
    twiml.redirect(
      { method: 'POST' },
      `${gatherActionUrl}&Digits=${encodeURIComponent(rawDigits)}${poundSuffix}`
    );
    res.type('text/xml');
    return res.send(twiml.toString());
  }

  // Case A: Voicemail Machine (or Fax) is currently on the line -> Stay SILENT unless a Live Human picks up!
  if (session.answeredBy === 'voicemail' || session.answeredBy === 'fax') {
    if (session.autoHangupOnVoicemail) {
      twiml.hangup();
      void finalizeCallRecording(session);
      res.type('text/xml');
      return res.send(twiml.toString());
    }

    if (
      session.answeredBy === 'voicemail' &&
      checkHumanPickupOnVoicemail(session, speechParam, rawDigits)
    ) {
      session.humanPickedUpAfterVoicemail = true;
      await applyAmdResult(
        session,
        'human',
        rawDigits ? 'human_keypad_after_voicemail' : 'human_speech_after_voicemail'
      );
      populateHumanGreetingTwiml(twiml, session, gatherActionUrl);
      res.type('text/xml');
      return res.send(twiml.toString());
    }

    // Still voicemail: keep silent, continue recording & listening for human pickup up to ~65s, then hang up silently
    session.silentPollCount = (session.silentPollCount || 0) + 1;
    persistSessionsToDisk();
    if (session.silentPollCount > 12) {
      twiml.hangup();
      void finalizeCallRecording(session);
      res.type('text/xml');
      return res.send(twiml.toString());
    }

    populateSilentListenTwiml(twiml, session, amdGateUrl, 5);
    res.type('text/xml');
    return res.send(twiml.toString());
  }

  // Case B: Direct Live Human already confirmed by async AMD
  if (session.answeredBy === 'human') {
    populateHumanGreetingTwiml(twiml, session, gatherActionUrl);
    res.type('text/xml');
    return res.send(twiml.toString());
  }

  // Case C: Initial pickup check (answeredBy is undefined or 'unknown')
  const elapsedSinceAnswer = session.answeredAt
    ? Date.now() - new Date(session.answeredAt).getTime()
    : 4000;
  const spokeLiveHumanGreeting =
    typeof speechParam === 'string' &&
    speechParam.trim().length > 0 &&
    !isVoicemailGreetingSpeech(speechParam);

  if (
    rawDigits.length > 0 ||
    spokeLiveHumanGreeting ||
    session.answeredBy === 'unknown' ||
    elapsedSinceAnswer >= 3200
  ) {
    await applyAmdResult(
      session,
      'human',
      rawDigits.length > 0
        ? 'keypad_pickup'
        : spokeLiveHumanGreeting
        ? 'live_human_speech'
        : 'direct_human_pickup'
    );
    populateHumanGreetingTwiml(twiml, session, gatherActionUrl);
    res.type('text/xml');
    return res.send(twiml.toString());
  }

  // Wait one more brief silent beat for async AMD to finish (< 3.2s)
  populateSilentListenTwiml(twiml, session, amdGateUrl, 2);
  res.type('text/xml');
  res.send(twiml.toString());
});

// 1a-2. Direct Human Start Endpoint (invoked immediately when async AMD or Operator confirms Live Human!)
app.all(XML_HUMAN_START_ROUTES, async (req: Request, res: Response) => {
  const session = findSession(req);
  const twiml = new twilio.twiml.VoiceResponse();

  if (!session) {
    twiml.hangup();
    res.type('text/xml');
    return res.send(twiml.toString());
  }

  const appBaseUrl = getPublicBaseUrl(req, session.publicBaseUrl);
  const matchedGatherBase =
    XML_GATHER_ROUTES.find((r) => req.path.includes(r.split('/')[2])) || '/api/twiml/gather';
  const gatherActionUrl = `${appBaseUrl}${matchedGatherBase}?callId=${encodeURIComponent(session.id)}`;

  if (session.answeredBy !== 'human') {
    await applyAmdResult(session, 'human', 'live_human_confirmed');
  }
  populateHumanGreetingTwiml(twiml, session, gatherActionUrl);

  res.type('text/xml');
  res.send(twiml.toString());
});

// 1b. Live Operator Cue during Gather - Speaks operator cue and resumes listening for DTMF & Speech
app.all(XML_CUE_GATHER_ROUTES, (req: Request, res: Response) => {
  const session = findSession(req);
  const twiml = new twilio.twiml.VoiceResponse();

  if (!session) {
    twiml.hangup();
    res.type('text/xml');
    return res.send(twiml.toString());
  }

  const appBaseUrl = getPublicBaseUrl(req, session.publicBaseUrl);
  const matchedBase = XML_GATHER_ROUTES.find((r) => req.path.includes(r.split('/')[2])) || '/api/twiml/gather';
  const gatherActionUrl = `${appBaseUrl}${matchedBase}?callId=${encodeURIComponent(session.id)}`;

  if (session.activeCue?.text) {
    const cueMsg = session.activeCue.text;
    session.activeCue = undefined;
    persistSessionsToDisk();
    twiml.say({ voice: session.voice as any }, cueMsg);
  }

  const gather = twiml.gather({
    action: gatherActionUrl,
    method: 'POST',
    input: ['dtmf', 'speech'],
    speechTimeout: 'auto',
    numDigits: getEffectiveMaxDigits(session.numDigits),
    finishOnKey: '#',
    timeout: 25,
  });
  gather.pause({ length: 1 });

  twiml.say({ voice: session.voice as any }, 'We did not receive your code. Goodbye.');
  twiml.hangup();

  session.status = 'collecting-input';
  persistSessionsToDisk();
  res.type('text/xml');
  res.send(twiml.toString());
});

// 2. XML Gather Callback - Captures Speech AND/OR Keypad Digits (1 to 16 digits; submits immediately on # or maxDigits)
//    CRITICAL RULE: ONLY play holdMessage ("Kindly hold while your information is being processed.")
//    AFTER the keypad code has been submitted (# pressed or up to maxDigits inputted)!
app.all(XML_GATHER_ROUTES, (req: Request, res: Response) => {
  const session = findSession(req);
  const rawDigitsParam = req.body.Digits ?? req.query.Digits;
  const speechParam = req.body.SpeechResult || req.body.Speech || req.query.SpeechResult;
  const confidenceParam = req.body.Confidence ? parseFloat(req.body.Confidence) : undefined;
  const twiml = new twilio.twiml.VoiceResponse();
  const appBaseUrl = getPublicBaseUrl(req, session?.publicBaseUrl);

  const matchedWaitBase = XML_WAIT_ROUTES.find((r) => req.path.includes(r.split('/')[2])) || '/api/twiml/wait-operator';
  const matchedGatherBase = XML_GATHER_ROUTES.find((r) => req.path.includes(r.split('/')[2])) || '/api/twiml/gather';

  if (!session) {
    twiml.say({ voice: 'Polly.Joanna' }, 'Thank you. Goodbye.');
    twiml.hangup();
    res.type('text/xml');
    return res.send(twiml.toString());
  }

  const gatherActionUrl = `${appBaseUrl}${matchedGatherBase}?callId=${encodeURIComponent(session.id)}`;
  const maxDigits = getEffectiveMaxDigits(session.numDigits);

  // Record any spoken words uttered by the caller
  if (typeof speechParam === 'string' && speechParam.trim()) {
    appendSpeechTranscript(session, speechParam, confidenceParam);
  }

  const viaPound =
    req.body?.FinishedOnKey === '#' ||
    req.query?.FinishedOnKey === '#' ||
    String(rawDigitsParam || '').includes('#');
  const rawDigits = rawDigitsParam ? String(rawDigitsParam).replace(/\D/g, '') : '';

  // Case A: Caller ONLY spoke or pressed '#' with zero digits -> DO NOT play holdMessage! Keep listening for keypad code & speech
  if (!rawDigits) {
    session.status = 'collecting-input';
    persistSessionsToDisk();

    const gatherContinue = twiml.gather({
      action: gatherActionUrl,
      method: 'POST',
      input: ['dtmf', 'speech'],
      speechTimeout: 'auto',
      numDigits: maxDigits,
      finishOnKey: '#',
      timeout: 25,
    });
    gatherContinue.pause({ length: 1 });

    const gatherReminder = twiml.gather({
      action: gatherActionUrl,
      method: 'POST',
      input: ['dtmf', 'speech'],
      speechTimeout: 'auto',
      numDigits: maxDigits,
      finishOnKey: '#',
      timeout: 20,
    });
    gatherReminder.say({ voice: session.voice as any }, session.script);

    twiml.say({ voice: session.voice as any }, 'We did not receive your code. Goodbye.');
    twiml.hangup();

    res.type('text/xml');
    return res.send(twiml.toString());
  }

  // Case B: Variable keypad code HAS been submitted (# pressed or up to maxDigits reached)!
  const enteredCode = rawDigits.slice(0, maxDigits);
  session.submittedViaPound = viaPound || undefined;

  // 1. MANUAL OPERATOR REVIEW MODE (Default) -> NOW play "Kindly hold while your information is being processed."
  if (session.verificationMode === 'manual') {
    session.pendingDigits = enteredCode;
    session.codeStatus = 'awaiting_operator';
    session.status = 'awaiting-operator';
    session.operatorDecision = 'pending';

    addSessionEvent(session, {
      type: 'dtmf',
      title: `Code Received (${enteredCode.length} Digits${viaPound ? ' • # Submitted' : ''}): [${enteredCode}] — Awaiting Operator Decision`,
      description: `Recipient inputted ${enteredCode.length}-digit code${viaPound ? ' and pressed #' : ''}. Playing post-code hold message while operator reviews.`,
      data: { digits: enteredCode, digitLength: enteredCode.length, submittedViaPound: viaPound, verificationMode: 'manual' },
    });

    const holdPrompt = session.holdMessage || 'Kindly hold while your information is being processed.';
    const waitUrl = `${appBaseUrl}${matchedWaitBase}?callId=${encodeURIComponent(session.id)}`;
    session.waitPollCount = 0;
    persistSessionsToDisk();

    twiml.say({ voice: session.voice as any }, holdPrompt);
    const holdGather = twiml.gather({
      action: waitUrl,
      method: 'POST',
      input: ['speech'],
      speechTimeout: 'auto',
      timeout: 2,
    });
    holdGather.pause({ length: 2 });
    twiml.redirect({ method: 'POST' }, waitUrl);

    res.type('text/xml');
    return res.send(twiml.toString());
  }

  // 2. AUTOMATIC CODE MATCH MODE
  const isValid = !session.expectedCode || enteredCode === session.expectedCode.trim();

  if (!isValid) {
    session.attempts = (session.attempts || 0) + 1;
    session.lastInvalidDigits = enteredCode;
    session.codeStatus = 'invalid';

    const maxAttempts = session.maxAttempts || 3;

    if (session.attempts < maxAttempts) {
      addSessionEvent(session, {
        type: 'error',
        title: `Invalid Code Entered (Attempt ${session.attempts}/${maxAttempts}): [${enteredCode}]`,
        description: `Entered code "${enteredCode}" does not match expected "${session.expectedCode}". Playing retry voice prompt.`,
        data: { entered: enteredCode, expected: session.expectedCode, attempt: session.attempts, maxAttempts },
      });

      twiml.say({ voice: session.voice as any }, session.invalidMessage || 'That code is incorrect. Please try again.');

      const gatherRetry = twiml.gather({
        action: gatherActionUrl,
        method: 'POST',
        input: ['dtmf', 'speech'],
        speechTimeout: 'auto',
        numDigits: maxDigits,
        finishOnKey: '#',
        timeout: 20,
      });
      gatherRetry.say({ voice: session.voice as any }, 'Please enter your code on your keypad now, followed by the pound sign.');

      twiml.say({ voice: session.voice as any }, 'We did not receive your code. Goodbye.');
      twiml.hangup();

      session.status = 'collecting-input';
      res.type('text/xml');
      return res.send(twiml.toString());
    } else {
      session.status = 'failed';
      session.codeStatus = 'max_exceeded';
      session.completedAt = new Date().toISOString();

      addSessionEvent(session, {
        type: 'error',
        title: 'Verification Failed: Maximum Attempts Exceeded',
        description: `Recipient entered incorrect code ${session.attempts} times. Terminating call.`,
        data: { attempts: session.attempts, maxAttempts },
      });

      twiml.say({ voice: session.voice as any }, 'Maximum incorrect attempts exceeded. Goodbye.');
      twiml.hangup();
      void finalizeCallRecording(session);

      res.type('text/xml');
      return res.send(twiml.toString());
    }
  }

  // AUTO VALID
  session.capturedDigits = enteredCode;
  session.codeStatus = 'valid';
  session.status = 'completed';
  session.completedAt = new Date().toISOString();

  addSessionEvent(session, {
    type: 'dtmf',
    title: `Code Verified Valid: [${enteredCode}]`,
    description: `Recipient entered valid ${enteredCode.length}-digit code [${enteredCode}]. Playing confirmation message.`,
    data: { digits: enteredCode, expected: session.expectedCode },
  });

  const confMsg = session.successMessage || 'Thank you. Your code has been verified successfully. Goodbye.';
  twiml.say({ voice: session.voice as any }, confMsg);
  twiml.hangup();

  addSessionEvent(session, {
    type: 'playback',
    title: 'Confirmation Voice Prompt Played',
    description: `Playing synthetic voice (${session.voice}): "${confMsg}"`,
    data: { message: confMsg },
  });

  void finalizeCallRecording(session);

  res.type('text/xml');
  res.send(twiml.toString());
});

// 3. XML Wait Operator Loop (Listens for Caller Speech while Polling Operator Decision)
app.all(XML_WAIT_ROUTES, (req: Request, res: Response) => {
  const session = findSession(req);
  const twiml = new twilio.twiml.VoiceResponse();
  const appBaseUrl = getPublicBaseUrl(req, session?.publicBaseUrl);

  const matchedWaitBase = XML_WAIT_ROUTES.find((r) => req.path.includes(r.split('/')[2])) || '/api/twiml/wait-operator';
  const matchedGatherBase = XML_GATHER_ROUTES.find((r) => req.path.includes(r.split('/')[2])) || '/api/twiml/gather';

  if (!session) {
    twiml.say({ voice: 'Polly.Joanna' }, 'Session has ended. Goodbye.');
    twiml.hangup();
    res.type('text/xml');
    return res.send(twiml.toString());
  }

  // Capture any speech spoken by caller while waiting on hold
  const holdSpeech = req.body?.SpeechResult || req.query?.SpeechResult;
  const holdConfidence = req.body?.Confidence ? parseFloat(req.body.Confidence) : undefined;
  if (typeof holdSpeech === 'string' && holdSpeech.trim()) {
    appendSpeechTranscript(session, holdSpeech, holdConfidence, 'On Hold');
  }

  const waitUrl = `${appBaseUrl}${matchedWaitBase}?callId=${encodeURIComponent(session.id)}`;
  const gatherActionUrl = `${appBaseUrl}${matchedGatherBase}?callId=${encodeURIComponent(session.id)}`;

  // Safety guard: never stay in hold loop if no keypad code has been submitted yet
  if (
    !session.pendingDigits &&
    !session.capturedDigits &&
    session.operatorDecision !== 'approved' &&
    session.operatorDecision !== 'rejected'
  ) {
    twiml.redirect({ method: 'POST' }, gatherActionUrl);
    res.type('text/xml');
    return res.send(twiml.toString());
  }

  // 1. Spoken cue from operator
  if (session.activeCue) {
    const cueMsg = session.activeCue.text;
    session.activeCue = undefined;
    persistSessionsToDisk();
    twiml.say({ voice: session.voice as any }, cueMsg);
    const cueListen = twiml.gather({
      action: waitUrl,
      method: 'POST',
      input: ['speech'],
      speechTimeout: 'auto',
      timeout: 2,
    });
    cueListen.pause({ length: 2 });
    twiml.redirect({ method: 'POST' }, waitUrl);
    res.type('text/xml');
    return res.send(twiml.toString());
  }

  // 2. Approved by operator — keep call open so operator can request another code or hang up manually
  if (session.operatorDecision === 'approved') {
    session.operatorDecision = undefined;
    session.capturedDigits = session.pendingDigits || session.capturedDigits;
    session.pendingDigits = undefined;
    session.codeStatus = 'valid';
    session.status = 'collecting-input';
    persistSessionsToDisk();

    const confMsg =
      session.successMessage || 'Thank you. Your code has been verified. Please stay on the line.';
    twiml.say({ voice: session.voice as any }, confMsg);

    const gatherNext = twiml.gather({
      action: gatherActionUrl,
      method: 'POST',
      input: ['dtmf', 'speech'],
      speechTimeout: 'auto',
      numDigits: getEffectiveMaxDigits(session.numDigits),
      finishOnKey: '#',
      timeout: 60,
    });
    gatherNext.pause({ length: 1 });
    twiml.redirect({ method: 'POST' }, waitUrl);

    addSessionEvent(session, {
      type: 'playback',
      title: 'Confirmation Message Played — Call Kept Open',
      description: `Playing synthetic voice: "${confMsg}". Line remains open for another code or manual hangup.`,
    });

    res.type('text/xml');
    return res.send(twiml.toString());
  }

  // 3. Rejected by operator
  if (session.operatorDecision === 'rejected') {
    session.operatorDecision = undefined;
    session.status = 'collecting-input';
    persistSessionsToDisk();

    const retryMsg = session.invalidMessage || 'That code is incorrect. Please re-enter your code now, followed by the pound sign.';
    twiml.say({ voice: session.voice as any }, retryMsg);

    const gatherRetry = twiml.gather({
      action: gatherActionUrl,
      method: 'POST',
      input: ['dtmf', 'speech'],
      speechTimeout: 'auto',
      numDigits: getEffectiveMaxDigits(session.numDigits),
      finishOnKey: '#',
      timeout: 25,
    });
    gatherRetry.say({ voice: session.voice as any }, 'Please enter your code on your keypad now, followed by the pound sign.');

    twiml.say({ voice: session.voice as any }, 'We did not receive your code. Goodbye.');
    twiml.hangup();

    res.type('text/xml');
    return res.send(twiml.toString());
  }

  // 4. Fast 2-second hold poll loop with active speech listening
  session.waitPollCount = (session.waitPollCount || 0) + 1;
  persistSessionsToDisk();
  if (session.waitPollCount % 6 === 0) {
    twiml.say({ voice: session.voice as any }, 'Thank you for your patience. Please continue to hold.');
  }
  const waitGather = twiml.gather({
    action: waitUrl,
    method: 'POST',
    input: ['speech'],
    speechTimeout: 'auto',
    timeout: 2,
  });
  waitGather.pause({ length: 2 });
  twiml.redirect({ method: 'POST' }, waitUrl);

  res.type('text/xml');
  res.send(twiml.toString());
});

// 4. XML Status Callback
app.all(XML_STATUS_ROUTES, (req: Request, res: Response) => {
  const session = findSession(req);

  if (session) {
    const callStatus = req.body.CallStatus || req.body.call_status;
    const duration = req.body.CallDuration ? parseInt(req.body.CallDuration, 10) : undefined;
    const rawAnsweredBy = req.body.AnsweredBy || req.body.machine_detection_result;
    const parsedAmd = parseAnsweredBy(rawAnsweredBy);
    if (parsedAmd) {
      void applyAmdResult(session, parsedAmd, String(rawAnsweredBy));
    }

    if (duration !== undefined) session.duration = duration;

    if (callStatus === 'initiated' && session.status === 'queued') {
      session.status = 'initiating';
      addSessionEvent(session, {
        type: 'call-state',
        title: 'Carrier Status: Initiated',
        description: 'Outbound call leg initiated on PSTN gateway.',
      });
    } else if (callStatus === 'ringing' && ['queued', 'initiating'].includes(session.status)) {
      session.status = 'ringing';
      addSessionEvent(session, {
        type: 'call-state',
        title: 'Carrier Status: Ringing',
        description: 'Recipient device is actively alerting.',
      });
    } else if (callStatus === 'in-progress' && ['queued', 'initiating', 'ringing'].includes(session.status)) {
      session.status = 'in-progress';
      persistSessionsToDisk();
      broadcastEvent(session.id, 'session-update', session);
    } else if (callStatus === 'completed') {
      session.status = 'completed';
      session.pendingDigits = undefined;
      session.activeCue = undefined;
      session.completedAt = new Date().toISOString();
      addSessionEvent(session, {
        type: 'call-state',
        title: 'Call Completed',
        description: `Session finished. Duration: ${duration || 0} seconds.`,
        data: { duration },
      });
      void finalizeCallRecording(session);
    } else if (['busy', 'no-answer', 'failed', 'canceled'].includes(callStatus)) {
      session.status = (callStatus === 'canceled' ? 'completed' : callStatus) as any;
      session.pendingDigits = undefined;
      session.activeCue = undefined;
      session.completedAt = new Date().toISOString();
      addSessionEvent(session, {
        type: 'call-state',
        title: `Call Ended (${callStatus})`,
        description: `Carrier returned status: ${callStatus}.`,
      });
      void finalizeCallRecording(session);
    }
  }

  res.sendStatus(200);
});

// 5. Answering Machine Detection (AMD) Callback (Twilio, Plivo, Telnyx, SignalWire)
app.all(XML_AMD_ROUTES, async (req: Request, res: Response) => {
  const session = findSession(req);
  if (session) {
    const rawAnsweredBy =
      req.body?.AnsweredBy ||
      req.body?.machine_detection_result ||
      req.body?.data?.payload?.result ||
      req.query?.AnsweredBy;
    const plivoMachine = req.body?.Machine ?? req.query?.Machine;
    const parsed = parseAnsweredBy(rawAnsweredBy, plivoMachine);
    if (parsed) {
      const label = String(
        rawAnsweredBy || (plivoMachine === 'true' ? 'plivo_machine' : 'plivo_human')
      );
      await applyAmdResult(session, parsed, label);

      // If async AMD confirmed a direct Live Human (or silent non-machine pickup 'unknown'),
      // immediately redirect the live call out of silent pause to start playing introGreeting + script!
      if (
        (parsed === 'human' || parsed === 'unknown') &&
        !session.promptsStarted &&
        session.answeredBy !== 'voicemail' &&
        session.answeredBy !== 'fax'
      ) {
        if (parsed === 'unknown') {
          await applyAmdResult(session, 'human', 'silent_live_human_pickup');
        }
        await redirectLiveCallToHumanStart(session);
      }
    }
  }
  res.sendStatus(200);
});

// 6. Call Recording Status Callback (Twilio, Plivo, Telnyx, SignalWire)
app.all(XML_RECORDING_ROUTES, async (req: Request, res: Response) => {
  const session = findSession(req);
  if (session) {
    const recUrl =
      req.body?.RecordingUrl ||
      req.body?.RecordUrl ||
      req.body?.recording_urls?.wav ||
      req.body?.recording_urls?.mp3 ||
      req.body?.data?.payload?.recording_urls?.wav ||
      req.body?.data?.payload?.recording_urls?.mp3 ||
      req.query?.RecordingUrl;
    const recSid = req.body?.RecordingSid || req.body?.RecordingID || req.body?.recording_id;
    const recStatus = (req.body?.RecordingStatus || req.body?.status || '').toLowerCase();
    const recDurationRaw = req.body?.RecordingDuration || req.body?.Duration;
    const recDuration = recDurationRaw ? parseInt(String(recDurationRaw), 10) : undefined;

    if (recSid) session.recordingSid = String(recSid);
    if (recDuration !== undefined && !Number.isNaN(recDuration) && recDuration > 0) {
      session.recordingDuration = recDuration;
    }

    if (recStatus === 'absent' || recStatus === 'failed') {
      if (!findCachedRecordingPath(session.id)) {
        session.recordingStatus = undefined;
        persistSessionsToDisk();
        broadcastEvent(session.id, 'session-update', session);
      }
    } else if (recStatus === 'in-progress') {
      if (!findCachedRecordingPath(session.id) && !['completed', 'failed', 'busy', 'no-answer'].includes(session.status)) {
        session.recordingStatus = 'recording';
        persistSessionsToDisk();
        broadcastEvent(session.id, 'session-update', session);
      }
    } else if (recUrl && (recStatus === 'completed' || !recStatus || req.body?.RecordUrl)) {
      session.providerRecordingUrl = String(recUrl);
      await downloadAndCacheRecording(session, String(recUrl));
    }
  }
  res.sendStatus(200);
});

// 7. Stream / Proxy Call Audio Recording for Instant Playback in Call History (strictly device-isolated)
app.get('/api/calls/:callId/recording', async (req: Request, res: Response) => {
  const deviceId = getRequestDeviceId(req);
  const session = getSessionById(req.params.callId);
  if (!deviceId || !session || session.deviceId !== deviceId) {
    return res.status(session ? 403 : 404).json({ error: 'Access denied or recording not found.' });
  }

  const safeId = session.id;

  // 1. Serve cached local file with full HTTP byte-range support
  let cached = findCachedRecordingPath(safeId);

  // 2. If not cached yet, try downloading from providerRecordingUrl or querying Twilio Recordings API
  if (!cached) {
    let remoteUrl = session.providerRecordingUrl;

    if (!remoteUrl && session.carrier === 'twilio' && session.providerCallSid?.startsWith('CA')) {
      try {
        const creds = getCallCredentials(session.id, session.deviceId);
        const sid = creds?.twilioSid;
        const token = creds?.twilioToken;
        if (sid && token) {
          const client = twilio(sid, token);
          const list = await client.recordings.list({ callSid: session.providerCallSid, limit: 1 });
          if (list.length > 0) {
            remoteUrl = `https://api.twilio.com/2010-04-01/Accounts/${sid}/Recordings/${list[0].sid}.wav?RequestedChannels=1`;
            session.providerRecordingUrl = remoteUrl;
            session.recordingSid = list[0].sid;
            if (list[0].duration) session.recordingDuration = parseInt(list[0].duration, 10) || undefined;
          }
        }
      } catch (err) {
        console.error('Error looking up Twilio recording:', err);
      }
    }

    if (remoteUrl) {
      await downloadAndCacheRecording(session, remoteUrl);
      cached = findCachedRecordingPath(session.id);
    }
  }

  if (!cached) {
    return res.status(404).json({ error: 'Call recording not available yet.' });
  }

  const stat = fs.statSync(cached.filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  if (req.query.download === '1') {
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="voicedrop-${safeId}${path.extname(cached.filePath)}"`
    );
  }

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    let start = parts[0] ? parseInt(parts[0], 10) : 0;
    let end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    if (Number.isNaN(start) || start < 0) start = 0;
    if (Number.isNaN(end) || end >= fileSize) end = fileSize - 1;
    if (start > end || start >= fileSize) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      return res.end();
    }
    const chunkSize = end - start + 1;
    const stream = fs.createReadStream(cached.filePath, { start, end });
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': cached.mimeType,
      'Cache-Control': 'private, max-age=300',
    });
    stream.pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Accept-Ranges': 'bytes',
      'Content-Type': cached.mimeType,
      'Cache-Control': 'private, max-age=300',
    });
    fs.createReadStream(cached.filePath).pipe(res);
  }
});

// 7b. Delete Saved Call Recording to Free Server Disk Space (strictly device-isolated; keeps call record & transcript)
app.delete('/api/calls/:callId/recording', (req: Request, res: Response) => {
  const deviceId = getRequestDeviceId(req);
  const session = getSessionById(req.params.callId);
  if (!session) {
    return res.status(404).json({ error: 'Call session not found.' });
  }
  if (!deviceId || session.deviceId !== deviceId) {
    return res.status(403).json({ error: 'Access denied for this device session.' });
  }

  const safeId = session.id.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) {
    return res.status(400).json({ error: 'Invalid call ID.' });
  }

  const resolvedRoot = path.resolve(RECORDINGS_DIR);
  const extensions = ['mp3', 'webm', 'wav', 'ogg', 'mp4', 'm4a'];
  let freedBytes = 0;
  let removedFiles = 0;

  for (const ext of extensions) {
    const candidatePath = path.resolve(RECORDINGS_DIR, `${safeId}.${ext}`);
    if (!candidatePath.startsWith(resolvedRoot + path.sep)) {
      continue;
    }
    try {
      if (fs.existsSync(candidatePath)) {
        const stat = fs.statSync(candidatePath);
        fs.unlinkSync(candidatePath);
        freedBytes += stat.size;
        removedFiles += 1;
      }
    } catch (err) {
      console.error(`Failed deleting recording file ${candidatePath}:`, err);
      return res.status(500).json({ error: 'Failed to delete recording file on server.' });
    }
  }

  session.recordingUrl = undefined;
  session.providerRecordingUrl = undefined;
  session.recordingSid = undefined;
  session.recordingDuration = undefined;
  session.recordingSizeBytes = undefined;
  session.localRecordingExt = undefined;
  session.recordingStatus = undefined;

  const freedLabel =
    freedBytes >= 1024 * 1024
      ? `${(freedBytes / (1024 * 1024)).toFixed(2)} MB`
      : freedBytes >= 1024
      ? `${Math.round(freedBytes / 1024)} KB`
      : `${freedBytes} B`;

  addSessionEvent(session, {
    type: 'recording',
    title: 'Recording Deleted to Free Space',
    description:
      removedFiles > 0
        ? `Audio file removed from server (${freedLabel} freed). Call details, digits, and transcript remain saved.`
        : 'Recording link cleared. Call details, digits, and transcript remain saved.',
    data: { freedBytes, removedFiles },
  });

  persistSessionsToDisk();
  broadcastEvent(session.id, 'session-update', session);

  return res.json({ success: true, freedBytes, removedFiles, session });
});

// 8. Upload Browser Simulator Call / Microphone Recording (strictly device-isolated, transcoded to compact HD MP3)
app.post('/api/calls/:callId/recording-upload', async (req: Request, res: Response) => {
  const deviceId = getRequestDeviceId(req);
  const session = getSessionById(req.params.callId);
  if (!session) {
    return res.status(404).json({ error: 'Call session not found' });
  }
  if (!deviceId || session.deviceId !== deviceId) {
    return res.status(403).json({ error: 'Access denied for this device session.' });
  }

  const { audioBase64, mimeType = 'audio/webm', duration } = req.body || {};
  if (!audioBase64 || typeof audioBase64 !== 'string') {
    if (session.recordingStatus === 'recording' && !findCachedRecordingPath(session.id)) {
      session.recordingStatus = undefined;
      persistSessionsToDisk();
      broadcastEvent(session.id, 'session-update', session);
    }
    return res.json({ success: true, cleared: true, session });
  }

  try {
    const cleanBase64 = audioBase64.includes(',') ? audioBase64.split(',')[1] : audioBase64;
    const buffer = Buffer.from(cleanBase64, 'base64');
    if (buffer.length === 0) {
      if (session.recordingStatus === 'recording' && !findCachedRecordingPath(session.id)) {
        session.recordingStatus = undefined;
        persistSessionsToDisk();
        broadcastEvent(session.id, 'session-update', session);
      }
      return res.json({ success: true, cleared: true, session });
    }

    const lowerMime = String(mimeType).toLowerCase();
    const rawExt = lowerMime.includes('mp4')
      ? 'mp4'
      : lowerMime.includes('ogg')
      ? 'ogg'
      : lowerMime.includes('wav')
      ? 'wav'
      : lowerMime.includes('mpeg') || lowerMime.includes('mp3')
      ? 'mp3'
      : 'webm';

    const safeId = session.id.replace(/[^a-zA-Z0-9_-]/g, '');
    const mp3OutPath = path.join(RECORDINGS_DIR, `${safeId}.mp3`);
    const hintDuration = typeof duration === 'number' && duration > 0 ? Math.round(duration) : undefined;
    if (hintDuration) {
      session.recordingDuration = hintDuration;
    }

    const transcoded = await transcodeToCompactHdMp3(buffer, rawExt, mp3OutPath);
    if (transcoded.ok) {
      markRecordingCompleted(session, mp3OutPath, 'mp3', hintDuration || transcoded.durationSec);
    } else {
      const outPath = path.join(RECORDINGS_DIR, `${safeId}.${rawExt}`);
      fs.writeFileSync(outPath, buffer);
      markRecordingCompleted(session, outPath, rawExt, hintDuration);
    }

    return res.json({
      success: true,
      session,
      recordingUrl: session.recordingUrl,
      recordingSizeBytes: session.recordingSizeBytes,
    });
  } catch (err: any) {
    console.error('Simulator recording upload error:', err);
    return res.status(500).json({ error: err.message || 'Failed to save recording' });
  }
});

// -------------------------------------------------------------
// PLIVO XML WEBHOOKS (Plivo Voice API)
// -------------------------------------------------------------
// 1. Plivo Outbound / Answer (Recording & Voice/DTMF Listening Start Immediately; Prompts Speak ONLY to Live Human!)
app.all(['/api/plivo/outbound', '/api/plivo/answer'], (req: Request, res: Response) => {
  const session = findSession(req);
  const appBaseUrl = getPublicBaseUrl(req, session?.publicBaseUrl);

  if (!session) {
    res.type('text/xml');
    return res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Speak>Welcome to VoiceDrop Interactive. Session could not be found.</Speak>
  <Hangup />
</Response>`);
  }

  if (!session.answeredAt) {
    session.answeredAt = new Date().toISOString();
  }
  session.status = 'in-progress';

  const plivoMachine = req.body?.Machine ?? req.query?.Machine;
  const parsedAmd = parseAnsweredBy(undefined, plivoMachine);
  if (parsedAmd) {
    void applyAmdResult(session, parsedAmd, plivoMachine === 'true' ? 'plivo_machine' : 'plivo_human');
    if (parsedAmd === 'voicemail' && session.autoHangupOnVoicemail) {
      void finalizeCallRecording(session);
      res.type('text/xml');
      return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup /></Response>`);
    }
  }

  addSessionEvent(session, {
    type: 'call-state',
    title: 'Call Connected (Plivo) — Listening & Recording Active',
    description:
      session.answeredBy === 'human'
        ? `Live human confirmed on ${session.to}. Playing immediate pickup greeting.`
        : `Listening for voice & keypad from start of call while verifying Live Human vs. Voicemail.`,
  });

  const gatherUrl = `${appBaseUrl}/api/plivo/gather?callId=${encodeURIComponent(session.id)}`;
  const gateUrl = `${appBaseUrl}/api/plivo/amd-gate?callId=${encodeURIComponent(session.id)}`;
  const recCallbackUrl = `${appBaseUrl}/api/plivo/recording?callId=${encodeURIComponent(session.id)}`;
  const recordTag =
    session.recordCall !== false
      ? `  <Record recordSession="true" fileFormat="wav" redirect="false" callbackUrl="${escapeXml(recCallbackUrl)}" callbackMethod="POST" />\n`
      : '';

  const maxDigits = getEffectiveMaxDigits(session.numDigits);

  if (session.answeredBy === 'human') {
    session.promptsStarted = true;
    session.status = 'collecting-input';
    addSessionEvent(session, {
      type: 'playback',
      title: 'Immediate Pickup Greeting Played',
      description: `Playing synthetic voice to Live Human: "${session.introGreeting}"`,
      data: { greeting: session.introGreeting },
    });
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
${recordTag}  <Speak>${escapeXml(session.introGreeting)}</Speak>
  <Speak>${escapeXml(session.script)}</Speak>
  <GetInput action="${escapeXml(gatherUrl)}" method="POST" inputType="dtmf speech" numDigits="${maxDigits}" finishOnKey="#" executionTimeout="25" digitEndTimeout="8" speechEndTimeout="auto">
    <Wait length="25" />
  </GetInput>
  <Speak>We did not receive your code. Thank you for your time. Goodbye.</Speak>
  <Hangup />
</Response>`;
    res.type('text/xml');
    return res.send(xml);
  }

  session.status = 'collecting-input';
  persistSessionsToDisk();
  const waitLen = session.answeredBy === 'voicemail' ? 5 : 2;
  const silentXml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
${recordTag}  <GetInput action="${escapeXml(gateUrl)}" method="POST" inputType="dtmf speech" numDigits="${maxDigits}" finishOnKey="#" executionTimeout="${waitLen}" speechEndTimeout="auto">
    <Wait length="${waitLen}" />
  </GetInput>
  <Redirect method="POST">${escapeXml(gateUrl)}</Redirect>
</Response>`;

  res.type('text/xml');
  res.send(silentXml);
});

// 1a. Plivo Silent AMD & Post-Voicemail Human-Pickup Gate
app.all(['/api/plivo/amd-gate', '/api/plivo/human-start'], async (req: Request, res: Response) => {
  const session = findSession(req);
  const appBaseUrl = getPublicBaseUrl(req, session?.publicBaseUrl);

  if (!session) {
    res.type('text/xml');
    return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup /></Response>`);
  }

  const maxDigits = getEffectiveMaxDigits(session.numDigits);
  const gatherUrl = `${appBaseUrl}/api/plivo/gather?callId=${encodeURIComponent(session.id)}`;
  const gateUrl = `${appBaseUrl}/api/plivo/amd-gate?callId=${encodeURIComponent(session.id)}`;
  const digitsParam = req.body.Digits || req.query.Digits;
  const rawDigits = digitsParam ? String(digitsParam).replace(/\D/g, '') : '';
  const finishedViaPound =
    req.body?.FinishedOnKey === '#' ||
    req.query?.FinishedOnKey === '#' ||
    String(digitsParam || '').includes('#');
  const speechParam = req.body.Speech || req.query.Speech;

  if (typeof speechParam === 'string' && speechParam.trim()) {
    appendSpeechTranscript(
      session,
      speechParam,
      undefined,
      session.answeredBy === 'voicemail' ? 'Voicemail Screening' : 'Pickup'
    );
  }

  if (rawDigits.length >= maxDigits || (finishedViaPound && rawDigits.length >= 1)) {
    if (session.answeredBy === 'voicemail') {
      session.humanPickedUpAfterVoicemail = true;
    }
    await applyAmdResult(session, 'human', 'plivo_keypad_submit');
    session.promptsStarted = true;
    const poundParam = finishedViaPound ? '&FinishedOnKey=%23' : '';
    res.type('text/xml');
    return res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Redirect method="POST">${escapeXml(`${gatherUrl}&Digits=${encodeURIComponent(rawDigits)}${poundParam}`)}</Redirect>
</Response>`);
  }

  const isDirectHumanStart = req.path.endsWith('/human-start');
  if (isDirectHumanStart && session.answeredBy !== 'human') {
    await applyAmdResult(session, 'human', 'plivo_live_human_confirmed');
  }

  if (!isDirectHumanStart && (session.answeredBy === 'voicemail' || session.answeredBy === 'fax')) {
    if (session.autoHangupOnVoicemail) {
      void finalizeCallRecording(session);
      res.type('text/xml');
      return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup /></Response>`);
    }

    if (
      session.answeredBy === 'voicemail' &&
      checkHumanPickupOnVoicemail(session, speechParam, rawDigits)
    ) {
      session.humanPickedUpAfterVoicemail = true;
      await applyAmdResult(session, 'human', 'plivo_human_after_voicemail');
    } else {
      session.silentPollCount = (session.silentPollCount || 0) + 1;
      persistSessionsToDisk();
      if (session.silentPollCount > 12) {
        void finalizeCallRecording(session);
        res.type('text/xml');
        return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup /></Response>`);
      }
      res.type('text/xml');
      return res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <GetInput action="${escapeXml(gateUrl)}" method="POST" inputType="dtmf speech" numDigits="${maxDigits}" finishOnKey="#" executionTimeout="5" speechEndTimeout="auto">
    <Wait length="5" />
  </GetInput>
  <Redirect method="POST">${escapeXml(gateUrl)}</Redirect>
</Response>`);
    }
  }

  const elapsedSinceAnswer = session.answeredAt
    ? Date.now() - new Date(session.answeredAt).getTime()
    : 4000;
  const spokeLiveHuman =
    typeof speechParam === 'string' &&
    speechParam.trim().length > 0 &&
    !isVoicemailGreetingSpeech(speechParam);

  if (
    session.answeredBy === 'human' ||
    rawDigits.length > 0 ||
    spokeLiveHuman ||
    session.answeredBy === 'unknown' ||
    elapsedSinceAnswer >= 3200
  ) {
    if (session.answeredBy !== 'human') {
      await applyAmdResult(session, 'human', 'plivo_direct_human_pickup');
    }
    session.promptsStarted = true;
    session.status = 'collecting-input';
    addSessionEvent(session, {
      type: 'playback',
      title: 'Immediate Pickup Greeting Played',
      description: `Playing synthetic voice to Live Human: "${session.introGreeting}"`,
      data: { greeting: session.introGreeting },
    });
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Speak>${escapeXml(session.introGreeting)}</Speak>
  <Speak>${escapeXml(session.script)}</Speak>
  <GetInput action="${escapeXml(gatherUrl)}" method="POST" inputType="dtmf speech" numDigits="${maxDigits}" finishOnKey="#" executionTimeout="25" digitEndTimeout="8" speechEndTimeout="auto">
    <Wait length="25" />
  </GetInput>
  <Speak>We did not receive your code. Thank you for your time. Goodbye.</Speak>
  <Hangup />
</Response>`;
    res.type('text/xml');
    return res.send(xml);
  }

  res.type('text/xml');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <GetInput action="${escapeXml(gateUrl)}" method="POST" inputType="dtmf speech" numDigits="${maxDigits}" finishOnKey="#" executionTimeout="2" speechEndTimeout="auto">
    <Wait length="2" />
  </GetInput>
  <Redirect method="POST">${escapeXml(gateUrl)}</Redirect>
</Response>`);
});

// 2. Plivo Gather Callback (Up to 16 digits; submits immediately on # or maxDigits + strict post-code hold message rule)
app.all('/api/plivo/gather', (req: Request, res: Response) => {
  const session = findSession(req);
  const digitsParam = req.body.Digits || req.query.Digits;
  const speechParam = req.body.Speech || req.query.Speech;
  const appBaseUrl = getPublicBaseUrl(req, session?.publicBaseUrl);

  if (!session) {
    res.type('text/xml');
    return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Speak>Thank you. Goodbye.</Speak><Hangup /></Response>`);
  }

  if (typeof speechParam === 'string' && speechParam.trim()) {
    appendSpeechTranscript(session, speechParam);
  }

  const maxDigits = getEffectiveMaxDigits(session.numDigits);
  const viaPound =
    req.body?.FinishedOnKey === '#' ||
    req.query?.FinishedOnKey === '#' ||
    String(digitsParam || '').includes('#');
  const rawDigits = digitsParam ? String(digitsParam).replace(/\D/g, '') : '';
  const gatherRetryUrl = `${appBaseUrl}/api/plivo/gather?callId=${encodeURIComponent(session.id)}`;

  // Speech-only or '#' with no digits -> DO NOT play holdMessage
  if (!rawDigits) {
    session.status = 'collecting-input';
    persistSessionsToDisk();
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <GetInput action="${escapeXml(gatherRetryUrl)}" method="POST" inputType="dtmf speech" numDigits="${maxDigits}" finishOnKey="#" executionTimeout="25" digitEndTimeout="8" speechEndTimeout="auto">
    <Wait length="1" />
  </GetInput>
  <Speak>We did not receive your code. Goodbye.</Speak>
  <Hangup />
</Response>`;
    res.type('text/xml');
    return res.send(xml);
  }

  const enteredCode = rawDigits.slice(0, maxDigits);
  session.submittedViaPound = viaPound || undefined;

  // 1. MANUAL OPERATOR REVIEW MODE -> Play holdMessage ONLY now after code input
  if (session.verificationMode === 'manual') {
    session.pendingDigits = enteredCode;
    session.codeStatus = 'awaiting_operator';
    session.status = 'awaiting-operator';
    session.operatorDecision = 'pending';

    addSessionEvent(session, {
      type: 'dtmf',
      title: `Code Received (${enteredCode.length} Digits${viaPound ? ' • # Submitted' : ''}): [${enteredCode}] — Awaiting Operator Decision`,
      description: `Caller entered ${enteredCode.length}-digit code${viaPound ? ' and pressed #' : ''}. Playing post-code hold message while dashboard operator reviews.`,
      data: { digits: enteredCode, digitLength: enteredCode.length, submittedViaPound: viaPound, verificationMode: 'manual' },
    });

    const holdPrompt = session.holdMessage || 'Kindly hold while your information is being processed.';
    const waitUrl = `${appBaseUrl}/api/plivo/wait-operator?callId=${encodeURIComponent(session.id)}`;
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Speak>${escapeXml(holdPrompt)}</Speak>
  <Wait length="2" />
  <Redirect method="POST">${escapeXml(waitUrl)}</Redirect>
</Response>`;
    res.type('text/xml');
    return res.send(xml);
  }

  // 2. AUTO MATCH MODE
  const isValid = !session.expectedCode || enteredCode === session.expectedCode.trim();
  if (!isValid) {
    session.attempts = (session.attempts || 0) + 1;
    session.lastInvalidDigits = enteredCode;
    session.codeStatus = 'invalid';
    const maxAttempts = session.maxAttempts || 3;

    if (session.attempts < maxAttempts) {
      addSessionEvent(session, {
        type: 'error',
        title: `Invalid Code Entered (Attempt ${session.attempts}/${maxAttempts}): [${enteredCode}]`,
        description: `Entered code "${enteredCode}" does not match expected "${session.expectedCode}". Prompting retry.`,
        data: { entered: enteredCode, expected: session.expectedCode, attempt: session.attempts, maxAttempts },
      });

      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Speak>${escapeXml(session.invalidMessage || 'That code is incorrect. Please try again.')}</Speak>
  <GetInput action="${escapeXml(gatherRetryUrl)}" method="POST" inputType="dtmf speech" numDigits="${maxDigits}" finishOnKey="#" executionTimeout="20">
    <Speak>Please enter your code on your keypad now, followed by the pound sign.</Speak>
  </GetInput>
  <Speak>We did not receive your code. Goodbye.</Speak>
  <Hangup />
</Response>`;
      session.status = 'collecting-input';
      res.type('text/xml');
      return res.send(xml);
    } else {
      session.status = 'failed';
      session.codeStatus = 'max_exceeded';
      session.completedAt = new Date().toISOString();

      addSessionEvent(session, {
        type: 'error',
        title: 'Verification Failed: Maximum Attempts Exceeded',
        description: `Recipient entered incorrect code ${session.attempts} times. Terminating call.`,
      });

      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Speak>Maximum incorrect attempts exceeded. Goodbye.</Speak>
  <Hangup />
</Response>`;
      void finalizeCallRecording(session);
      res.type('text/xml');
      return res.send(xml);
    }
  }

  // AUTO VALID
  session.capturedDigits = enteredCode;
  session.codeStatus = 'valid';
  session.status = 'completed';
  session.completedAt = new Date().toISOString();

  addSessionEvent(session, {
    type: 'dtmf',
    title: `Code Verified Valid: [${enteredCode}]`,
    description: `Recipient entered valid code [${enteredCode}]. Playing confirmation message.`,
  });

  const confMsg = session.successMessage || 'Thank you. Your code has been verified successfully. Goodbye.';
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Speak>${escapeXml(confMsg)}</Speak>
  <Hangup />
</Response>`;
  void finalizeCallRecording(session);
  res.type('text/xml');
  return res.send(xml);
});

// 3. Plivo Wait Operator Loop
app.all('/api/plivo/wait-operator', (req: Request, res: Response) => {
  const session = findSession(req);
  const appBaseUrl = getPublicBaseUrl(req, session?.publicBaseUrl);

  if (!session) {
    res.type('text/xml');
    return res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Speak>Session has ended. Goodbye.</Speak>
  <Hangup />
</Response>`);
  }

  if (typeof req.body?.Speech === 'string' && req.body.Speech.trim()) {
    appendSpeechTranscript(session, req.body.Speech, undefined, 'On Hold');
  }

  // 1. Spoken cue from operator
  if (session.activeCue) {
    const cueMsg = session.activeCue.text;
    session.activeCue = undefined;
    const waitUrl = `${appBaseUrl}/api/plivo/wait-operator?callId=${encodeURIComponent(session.id)}`;
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Speak>${escapeXml(cueMsg)}</Speak>
  <Wait length="2" />
  <Redirect method="POST">${escapeXml(waitUrl)}</Redirect>
</Response>`;
    res.type('text/xml');
    return res.send(xml);
  }

  // 2. Approved by operator — keep call open for additional codes or manual hangup
  if (session.operatorDecision === 'approved') {
    session.operatorDecision = undefined;
    session.capturedDigits = session.pendingDigits || session.capturedDigits;
    session.pendingDigits = undefined;
    session.codeStatus = 'valid';
    session.status = 'collecting-input';
    persistSessionsToDisk();

    const gatherUrl = `${appBaseUrl}/api/plivo/gather?callId=${encodeURIComponent(session.id)}`;
    const waitUrl = `${appBaseUrl}/api/plivo/wait-operator?callId=${encodeURIComponent(session.id)}`;
    const confMsg =
      session.successMessage || 'Thank you. Your code has been verified. Please stay on the line.';
    addSessionEvent(session, {
      type: 'playback',
      title: 'Confirmation Message Played — Call Kept Open',
      description: `Playing synthetic voice: "${confMsg}". Line remains open for another code or manual hangup.`,
    });

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Speak>${escapeXml(confMsg)}</Speak>
  <GetInput action="${escapeXml(gatherUrl)}" method="POST" inputType="dtmf speech" numDigits="${getEffectiveMaxDigits(session.numDigits)}" finishOnKey="#" executionTimeout="60" />
  <Redirect method="POST">${escapeXml(waitUrl)}</Redirect>
</Response>`;
    res.type('text/xml');
    return res.send(xml);
  }

  // 3. Rejected by operator
  if (session.operatorDecision === 'rejected') {
    session.operatorDecision = undefined;
    session.status = 'collecting-input';

    const gatherUrl = `${appBaseUrl}/api/plivo/gather?callId=${encodeURIComponent(session.id)}`;
    const retryMsg = session.invalidMessage || 'That code is incorrect. Please re-enter your code now, followed by the pound sign.';
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Speak>${escapeXml(retryMsg)}</Speak>
  <GetInput action="${escapeXml(gatherUrl)}" method="POST" inputType="dtmf speech" numDigits="${getEffectiveMaxDigits(session.numDigits)}" finishOnKey="#" executionTimeout="20">
    <Speak>Please enter your code on your keypad now, followed by the pound sign.</Speak>
  </GetInput>
  <Speak>We did not receive your code. Goodbye.</Speak>
  <Hangup />
</Response>`;
    res.type('text/xml');
    return res.send(xml);
  }

  // 4. Fast 2-second Plivo hold poll loop
  session.waitPollCount = (session.waitPollCount || 0) + 1;
  persistSessionsToDisk();
  const waitUrl = `${appBaseUrl}/api/plivo/wait-operator?callId=${encodeURIComponent(session.id)}`;
  const comfortLine =
    session.waitPollCount % 6 === 0
      ? '  <Speak>Thank you for your patience. Please continue to hold.</Speak>\n'
      : '';
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
${comfortLine}  <GetInput action="${escapeXml(waitUrl)}" method="POST" inputType="speech" executionTimeout="2" speechEndTimeout="auto">
    <Wait length="2" />
  </GetInput>
  <Redirect method="POST">${escapeXml(waitUrl)}</Redirect>
</Response>`;
  res.type('text/xml');
  res.send(xml);
});

// 4. Plivo Status Callback
app.all('/api/plivo/status', (req: Request, res: Response) => {
  const session = findSession(req);
  if (session) {
    const callStatus = req.body.CallStatus || req.body.Status;
    const duration = req.body.Duration ? parseInt(req.body.Duration, 10) : undefined;
    if (duration !== undefined) session.duration = duration;

    if (callStatus === 'completed' || callStatus === 'hangup') {
      session.status = 'completed';
      session.completedAt = new Date().toISOString();
      addSessionEvent(session, {
        type: 'call-state',
        title: 'Call Completed (Plivo)',
        description: `Session finished. Duration: ${duration || 0} seconds.`,
      });
      void finalizeCallRecording(session);
    } else if (['busy', 'failed', 'no-answer', 'cancel'].includes(String(callStatus).toLowerCase())) {
      session.status = 'failed';
      session.completedAt = new Date().toISOString();
      void finalizeCallRecording(session);
    }
  }
  res.sendStatus(200);
});


// Operator Action Endpoint - Direct manual control of call flow and audio prompts (device-isolated)
app.post('/api/call/operator-action', async (req: Request, res: Response) => {
  const deviceId = getRequestDeviceId(req);
  const { callId, action, customMessage, customTwilio, carriersConfig = {} } = req.body;
  const session = getSessionById(callId);

  if (!session) {
    return res.status(404).json({ error: 'Call session not found' });
  }
  if (!deviceId || session.deviceId !== deviceId) {
    return res.status(403).json({ error: 'Access denied for this device session.' });
  }

  const isCueAction = ['hold', 'incorrect_prompt', 'custom_cue'].includes(action);

  switch (action) {
    case 'approve':
      session.operatorDecision = 'approved';
      session.approvedCount = (session.approvedCount || 0) + 1;
      session.capturedDigits = session.pendingDigits || session.capturedDigits;
      session.pendingDigits = undefined;
      session.activeCue = undefined;
      session.holdMusicActive = false;
      session.codeStatus = 'valid';
      session.status = 'collecting-input';

      addSessionEvent(session, {
        type: 'dtmf',
        title: `Operator Approved Code: [${session.capturedDigits}] — Call Kept Open`,
        description: `Code marked valid. Playing confirmation message while keeping the call open so you can request another code or end the call manually.`,
        data: {
          digits: session.capturedDigits,
          decision: 'approved',
          approvedCount: session.approvedCount,
        },
      });
      break;

    case 'reject':
      session.operatorDecision = 'rejected';
      session.attempts = (session.attempts || 0) + 1;
      session.lastInvalidDigits = session.pendingDigits;
      session.pendingDigits = undefined;
      session.codeStatus = 'invalid';
      session.status = 'collecting-input';

      addSessionEvent(session, {
        type: 'error',
        title: `Operator Rejected Code (Attempt ${session.attempts}): [${session.lastInvalidDigits}]`,
        description: `Operator marked code as incorrect. Playing retry voice prompt to caller.`,
        data: { rejectedDigits: session.lastInvalidDigits, attempts: session.attempts },
      });
      break;

    case 'hold': {
      if (session.answeredBy === 'voicemail' && !session.humanPickedUpAfterVoicemail) {
        return res.status(400).json({
          error: 'Voicemail machine is on the line. Hold music is muted until a live human picks up.',
        });
      }
      const holdText = customMessage || session.holdMessage || 'Kindly hold while your information is being processed.';
      session.activeCue = { text: holdText, timestamp: new Date().toISOString() };
      addSessionEvent(session, {
        type: 'playback',
        title: 'Operator Triggered: "Kindly Hold / Please Wait"',
        description: `Prompting recipient: "${holdText}" — soft ambient jazz music follows automatically.`,
        data: { cue: holdText },
      });
      break;
    }

    case 'stop_hold_music': {
      const stopped = session.isSimulated
        ? stopSimulatedHoldMusic(session.id)
        : stopFonosterHoldMusic(session.id);
      if (session.holdMusicActive || stopped) {
        session.holdMusicActive = false;
        addSessionEvent(session, {
          type: 'system',
          title: 'Hold Music Stopped',
          description: 'Operator manually stopped the ambient jazz waiting music.',
          data: { holdMusic: false },
        });
      }
      return res.json({ success: true, session });
    }

    case 'incorrect_prompt': {
      const incorrectText = customMessage || session.invalidMessage || 'The code entered is incorrect. Please try again.';
      session.activeCue = { text: incorrectText, timestamp: new Date().toISOString() };
      addSessionEvent(session, {
        type: 'playback',
        title: 'Operator Triggered: "Code Incorrect"',
        description: `Prompting recipient: "${incorrectText}"`,
        data: { cue: incorrectText },
      });
      break;
    }

    case 'start_human_greeting': {
      if (session.answeredBy === 'voicemail') {
        session.humanPickedUpAfterVoicemail = true;
      }
      await applyAmdResult(session, 'human', 'operator_confirmed_human');

      if (session.isSimulated) {
        session.promptsStarted = true;
        session.status = 'collecting-input';
        addSessionEvent(session, {
          type: 'playback',
          title: 'Immediate Pickup Greeting Played',
          description: `Operator confirmed live human. Playing synthetic voice: "${session.introGreeting}"`,
          data: { greeting: session.introGreeting, voice: session.voice },
        });
      } else {
        await redirectLiveCallToHumanStart(session, customTwilio, carriersConfig);
      }
      break;
    }

    case 'custom_cue':
      if (session.answeredBy === 'voicemail' && !session.humanPickedUpAfterVoicemail) {
        return res.status(400).json({
          error: 'Voicemail machine is on the line. Click "Human Picked Up — Play Greeting" first if a live person answered.',
        });
      }
      if (customMessage) {
        session.activeCue = { text: customMessage.trim(), timestamp: new Date().toISOString() };
        addSessionEvent(session, {
          type: 'playback',
          title: `Operator Spoke to Recipient: "${customMessage.trim()}"`,
          description: `Synthetic voice playing custom message to caller.`,
          data: { cue: customMessage.trim() },
        });
      }
      break;

    default:
      return res.status(400).json({ error: `Unknown operator action: ${action}` });
  }

  // If this is a live Twilio call and the caller is currently in <Gather> (not yet in wait-operator loop),
  // redirect the live call leg to /api/twiml/cue-gather so they hear the operator cue immediately and resume <Gather>!
  if (
    !session.isSimulated &&
    isCueAction &&
    session.activeCue &&
    ['in-progress', 'collecting-input'].includes(session.status)
  ) {
    const providerSid = session.providerCallSid || session.id;
    const carrier = session.carrier || 'twilio';
    const appBaseUrl = getPublicBaseUrl(req, session.publicBaseUrl);

    if (carrier === 'twilio' && providerSid.startsWith('CA')) {
      try {
        const creds = getCallCredentials(session.id, session.deviceId);
        const accountSid =
          carriersConfig.twilio?.accountSid ||
          customTwilio?.accountSid ||
          creds?.twilioSid;
        const authToken =
          carriersConfig.twilio?.authToken ||
          customTwilio?.authToken ||
          creds?.twilioToken;
        if (accountSid && authToken) {
          const client = twilio(accountSid, authToken);
          await client.calls(providerSid).update({
            url: `${appBaseUrl}/api/twiml/cue-gather?callId=${encodeURIComponent(session.id)}`,
            method: 'POST',
          });
        }
      } catch (err) {
        console.error('Error redirecting live Twilio call for cue:', err);
      }
    }
  }

  // Live Fonoster VoiceStream direct command execution (approve / reject / spoken cues)
  if (!session.isSimulated && session.carrier === 'fonoster') {
    const fState = getActiveFonosterState(session.id);
    if (fState && !fState.transport.ended) {
      if (action === 'approve') {
        const confMsg =
          session.successMessage ||
          'Thank you. Your code has been verified. Please stay on the line.';
        fState.digitBuffer = '';
        session.status = 'collecting-input';
        session.holdMusicActive = false;
        addSessionEvent(session, {
          type: 'playback',
          title: 'Confirmation Message Played — Call Kept Open',
          description: `Playing synthetic voice: "${confMsg}". Line remains active for another code or manual hangup.`,
        });
        void sayOnFonosterCall(session.id, confMsg, {
          interruptible: true,
          preempt: true,
        });
      } else if (action === 'reject') {
        session.operatorDecision = undefined;
        fState.digitBuffer = '';
        const retryMsg =
          session.invalidMessage ||
          'That code is incorrect. Please re-enter your code now, followed by the pound sign.';
        void sayOnFonosterCall(session.id, retryMsg, {
          interruptible: true,
          preempt: true,
        });
      } else if (isCueAction && session.activeCue) {
        const cueText = session.activeCue.text;
        session.activeCue = undefined;
        void (async () => {
          const spoken = await sayOnFonosterCall(session.id, cueText, {
            interruptible: true,
            preempt: true,
          });
          if (action === 'hold' && spoken) {
            launchHoldMusicWithTelemetry(session);
          }
        })();
      }
    }
  }

  // Live Simulator VoiceStream direct command execution (identical parity with live calls!)
  if (session.isSimulated) {
    ensureSimulatedCallState(session.id, session.voice);
    if (action === 'approve') {
      const confMsg =
        session.successMessage ||
        'Thank you. Your code has been verified. Please stay on the line.';
      session.status = 'collecting-input';
      session.holdMusicActive = false;
      void sayOnSimulatedCall(session.id, confMsg, { preempt: true });
    } else if (action === 'reject') {
      session.operatorDecision = undefined;
      session.holdMusicActive = false;
      const retryMsg =
        session.invalidMessage ||
        'That code is incorrect. Please re-enter your code now, followed by the pound sign.';
      void sayOnSimulatedCall(session.id, retryMsg, { preempt: true });
    } else if (action === 'start_human_greeting') {
      session.holdMusicActive = false;
      void (async () => {
        const gOk = await sayOnSimulatedCall(session.id, session.introGreeting, { preempt: true });
        if (gOk && session.script) {
          await sayOnSimulatedCall(session.id, session.script, { preempt: false });
        }
      })();
    } else if (isCueAction && session.activeCue) {
      const cueText = session.activeCue.text;
      session.holdMusicActive = false;
      void (async () => {
        const spoken = await sayOnSimulatedCall(session.id, cueText, { preempt: true });
        if (action === 'hold' && spoken) {
          launchHoldMusicWithTelemetry(session);
        }
      })();
    }
  }

  res.json({ success: true, session });
});

// Simulator Action Webhook - Used by the interactive phone mockup in the browser (device-isolated)
app.post('/api/call/simulate-event', async (req: Request, res: Response) => {
  const deviceId = getRequestDeviceId(req);
  const { callId, action, digits, submittedViaPound, speech, confidence } = req.body;
  const session = getSessionById(callId);

  if (!session) {
    return res.status(404).json({ error: 'Call session not found' });
  }
  if (!deviceId || session.deviceId !== deviceId) {
    return res.status(403).json({ error: 'Access denied for this device session.' });
  }

  switch (action) {
    case 'answer':
      session.status = 'in-progress';
      session.answeredAt = new Date().toISOString();
      session.promptsStarted = true;
      if (session.recordCall !== false) {
        session.recordingStatus = 'recording';
      }
      await applyAmdResult(session, 'human', 'simulator_human_answer');

      addSessionEvent(session, {
        type: 'call-state',
        title: 'Direct Live Human Answered Call',
        description: `Call connected with live human on ${session.to}. Listening, recording & playing immediate pickup greeting.`,
      });

      addSessionEvent(session, {
        type: 'playback',
        title: 'Immediate Pickup Greeting Played',
        description: `Playing synthetic voice: "${session.introGreeting}"`,
        data: { greeting: session.introGreeting, voice: session.voice },
      });

      session.status = 'collecting-input';
      addSessionEvent(session, {
        type: 'gather',
        title: `Listening for ${session.numDigits}-Digit Code & Live Voice`,
        description: `Prompting: "${session.script}" (${session.verificationMode === 'manual' ? 'Manual Operator Decision' : 'Auto Match'})`,
      });
      ensureSimulatedCallState(session.id, session.voice);
      void (async () => {
        const gOk = await sayOnSimulatedCall(session.id, session.introGreeting, { preempt: true });
        if (gOk && session.script) {
          await sayOnSimulatedCall(session.id, session.script, { preempt: false });
        }
      })();
      break;

    case 'voicemail': {
      ensureSimulatedCallState(session.id, session.voice);
      stopSimulatedPlayback(session.id);
      session.holdMusicActive = false;
      session.status = 'in-progress';
      session.answeredAt = new Date().toISOString();
      session.voicemailDetectedAt = session.answeredAt;
      // CRITICAL: Never play greeting or prompts to a Voicemail Machine!
      session.promptsStarted = false;
      if (session.recordCall !== false) {
        session.recordingStatus = 'recording';
      }
      await applyAmdResult(session, 'voicemail', 'simulator_machine_start');
      appendSpeechTranscript(
        session,
        `Your call has been forwarded to an automated voice messaging system for ${session.to}. At the tone, please record your message.`,
        0.98,
        'Voicemail Greeting'
      );
      session.voicemailGreetingComplete = true;
      if (session.autoHangupOnVoicemail) {
        endSimulatedCall(session.id);
      } else {
        session.status = 'collecting-input';
        addSessionEvent(session, {
          type: 'gather',
          title: 'Silent Listening Active on Voicemail (Prompts Muted)',
          description: 'Listening for voice/DTMF & recording from call start. Will play pickup greeting immediately if a human takes the phone.',
        });
      }
      break;
    }

    case 'screener': {
      ensureSimulatedCallState(session.id, session.voice);
      stopSimulatedPlayback(session.id);
      session.holdMusicActive = false;
      session.status = 'in-progress';
      session.answeredAt = new Date().toISOString();
      session.voicemailDetectedAt = session.answeredAt;
      session.promptsStarted = false;
      if (session.recordCall !== false) {
        session.recordingStatus = 'recording';
      }
      await applyAmdResult(session, 'voicemail', 'simulator_call_screener_bot');
      appendSpeechTranscript(
        session,
        'Hi, the person you are calling is using a screening service. Please state your name and reason for calling.',
        0.96,
        'Automated Call Screener'
      );
      session.voicemailGreetingComplete = true;
      if (session.autoHangupOnVoicemail) {
        endSimulatedCall(session.id);
      } else {
        session.status = 'collecting-input';
        addSessionEvent(session, {
          type: 'gather',
          title: 'Call Screener Bot Muted (Zero Prompts Sent)',
          description: 'Automated screener intercepted silently. Will wake up immediately if a live human answers.',
        });
      }
      break;
    }

    case 'human_pickup': {
      session.humanPickedUpAfterVoicemail = true;
      session.promptsStarted = true;
      session.status = 'collecting-input';
      await applyAmdResult(session, 'human', 'simulator_human_picked_up_after_voicemail');

      addSessionEvent(session, {
        type: 'playback',
        title: 'Immediate Pickup Greeting Played',
        description: `Human took the phone after voicemail! Playing immediate pickup greeting: "${session.introGreeting}"`,
        data: { greeting: session.introGreeting, voice: session.voice },
      });

      addSessionEvent(session, {
        type: 'gather',
        title: `Listening for ${session.numDigits}-Digit Code & Live Voice`,
        description: `Prompting live human: "${session.script}"`,
      });
      ensureSimulatedCallState(session.id, session.voice);
      void (async () => {
        const gOk = await sayOnSimulatedCall(session.id, session.introGreeting, { preempt: true });
        if (gOk && session.script) {
          await sayOnSimulatedCall(session.id, session.script, { preempt: false });
        }
      })();
      break;
    }

    case 'speech':
      if (typeof speech === 'string' && speech.trim()) {
        appendSpeechTranscript(
          session,
          speech.trim(),
          typeof confidence === 'number' ? confidence : 0.95
        );

        // If voicemail answered earlier and a human now speaks on the line (e.g. "Hello?"), start greeting immediately!
        if (
          session.answeredBy === 'voicemail' &&
          !session.promptsStarted &&
          checkHumanPickupOnVoicemail(session, speech.trim())
        ) {
          session.humanPickedUpAfterVoicemail = true;
          session.promptsStarted = true;
          session.status = 'collecting-input';
          await applyAmdResult(session, 'human', 'human_voice_after_voicemail');

          addSessionEvent(session, {
            type: 'playback',
            title: 'Immediate Pickup Greeting Played',
            description: `Live human voice detected after voicemail! Playing greeting: "${session.introGreeting}"`,
            data: { greeting: session.introGreeting, voice: session.voice },
          });

          return res.json({
            success: true,
            session,
            humanPickedUp: true,
          });
        }
      }
      break;

    case 'dtmf':
      if (digits !== undefined && digits !== null) {
        const maxDigits = getEffectiveMaxDigits(session.numDigits);
        const viaPound = Boolean(submittedViaPound) || String(digits).includes('#');
        const rawDigits = String(digits).replace(/\D/g, '').slice(0, maxDigits);

        if (!rawDigits) {
          return res.json({
            success: true,
            session,
            codeStatus: 'partial',
            message: 'Please enter your code digits before pressing #.',
          });
        }

        // If voicemail was active and a human pressed digits on the handset, wake up human greeting immediately
        if (session.answeredBy === 'voicemail' && !session.promptsStarted) {
          session.humanPickedUpAfterVoicemail = true;
          session.promptsStarted = true;
          session.status = 'collecting-input';
          await applyAmdResult(session, 'human', 'human_keypad_after_voicemail');
          addSessionEvent(session, {
            type: 'playback',
            title: 'Immediate Pickup Greeting Played',
            description: `Keypad wakeup after voicemail! Playing greeting: "${session.introGreeting}"`,
          });

          if (!viaPound && rawDigits.length < maxDigits) {
            return res.json({
              success: true,
              session,
              humanPickedUp: true,
              codeStatus: 'wakeup',
            });
          }
        }

        const enteredCode = rawDigits;
        session.submittedViaPound = viaPound || undefined;

        // 1. MANUAL OPERATOR CONTROL MODE -> Now play post-code holdMessage
        if (session.verificationMode === 'manual') {
          session.pendingDigits = enteredCode;
          session.codeStatus = 'awaiting_operator';
          session.status = 'awaiting-operator';
          session.operatorDecision = 'pending';

          addSessionEvent(session, {
            type: 'dtmf',
            title: `Code Received (${enteredCode.length} Digits${viaPound ? ' • # Submitted' : ''}): [${enteredCode}] — Awaiting Operator Decision`,
            description: `Caller entered ${enteredCode.length}-digit code${viaPound ? ' and hit #' : ''}. Playing hold message while operator reviews in web console.`,
            data: { digits: enteredCode, digitLength: enteredCode.length, submittedViaPound: viaPound, verificationMode: 'manual' },
          });

          const simHoldMsg = session.holdMessage || 'Kindly hold while your information is being processed.';
          ensureSimulatedCallState(session.id, session.voice);
          void (async () => {
            const spoken = await sayOnSimulatedCall(session.id, simHoldMsg, { preempt: true });
            if (spoken) {
              launchHoldMusicWithTelemetry(session);
            }
          })();

          return res.json({
            success: true,
            session,
            codeStatus: 'awaiting_operator',
            pendingDigits: enteredCode,
            message: simHoldMsg,
          });
        }

        // 2. AUTO MATCH MODE
        const isValid = !session.expectedCode || enteredCode === session.expectedCode.trim();

        if (!isValid) {
          session.attempts = (session.attempts || 0) + 1;
          session.lastInvalidDigits = enteredCode;
          session.codeStatus = 'invalid';

          const maxAttempts = session.maxAttempts || 3;

          if (session.attempts < maxAttempts) {
            const invalidMsg = session.invalidMessage || 'That code is incorrect. Please re-enter your code now, followed by the pound sign.';
            addSessionEvent(session, {
              type: 'error',
              title: `Invalid Code Entered (Attempt ${session.attempts}/${maxAttempts}): [${enteredCode}]`,
              description: `Entered code "${enteredCode}" does not match expected "${session.expectedCode}". Prompting recipient to try again.`,
              data: { entered: enteredCode, expected: session.expectedCode, attempt: session.attempts, maxAttempts },
            });
            ensureSimulatedCallState(session.id, session.voice);
            session.holdMusicActive = false;
            void sayOnSimulatedCall(session.id, invalidMsg, { preempt: true });

            return res.json({
              success: true,
              session,
              codeStatus: 'invalid',
              attempts: session.attempts,
              maxAttempts,
              message: invalidMsg,
            });
          } else {
            session.status = 'failed';
            session.codeStatus = 'max_exceeded';
            session.holdMusicActive = false;
            session.completedAt = new Date().toISOString();

            addSessionEvent(session, {
              type: 'error',
              title: 'Verification Failed: Maximum Attempts Exceeded',
              description: `Maximum incorrect code attempts (${session.attempts}) reached. Ending call.`,
            });
            ensureSimulatedCallState(session.id, session.voice);
            void (async () => {
              await sayOnSimulatedCall(session.id, 'Maximum attempts reached. Goodbye.', { preempt: true });
              endSimulatedCall(session.id);
            })();
            void finalizeCallRecording(session);

            return res.json({
              success: true,
              session,
              codeStatus: 'max_exceeded',
              message: 'Maximum attempts reached. Goodbye.',
            });
          }
        }

        // VALID CODE IN AUTO MODE
        const okMsg = session.successMessage || 'Thank you. Your code has been verified successfully. Goodbye.';
        session.capturedDigits = enteredCode;
        session.codeStatus = 'valid';
        session.holdMusicActive = false;

        addSessionEvent(session, {
          type: 'dtmf',
          title: `Code Verified Valid: [${enteredCode}]`,
          description: `Keypad capture: Correct ${enteredCode.length}-digit code [${enteredCode}] verified! Playing confirmation.`,
          data: { digits: enteredCode, expected: session.expectedCode },
        });
        ensureSimulatedCallState(session.id, session.voice);
        void (async () => {
          await sayOnSimulatedCall(session.id, okMsg, { preempt: true });
          endSimulatedCall(session.id);
        })();

        setTimeout(() => {
          session.status = 'completed';
          session.completedAt = new Date().toISOString();
          addSessionEvent(session, {
            type: 'call-state',
            title: 'Call Interaction Finalized',
            description: `Confirmation message played: "${okMsg}". Call completed.`,
          });
          endSimulatedCall(session.id);
          void finalizeCallRecording(session);
        }, 1200);

        return res.json({
          success: true,
          session,
          codeStatus: 'valid',
          message: okMsg,
        });
      }
      break;

    case 'decline':
    case 'hangup':
      session.status = action === 'decline' ? 'busy' : 'completed';
      session.pendingDigits = undefined;
      session.activeCue = undefined;
      session.holdMusicActive = false;
      session.completedAt = new Date().toISOString();
      endSimulatedCall(session.id);
      addSessionEvent(session, {
        type: 'call-state',
        title: action === 'decline' ? 'Recipient Declined Call' : 'Call Terminated (Hangup)',
        description: `User pressed end call.`,
      });
      void finalizeCallRecording(session);
      break;

    default:
      return res.status(400).json({ error: `Unknown simulator action: ${action}` });
  }

  res.json({ success: true, session });
});

// Hangup endpoint from dashboard (device-isolated)
app.post('/api/call/hangup', async (req: Request, res: Response) => {
  const deviceId = getRequestDeviceId(req);
  const { callId, customTwilio, carriersConfig = {} } = req.body;
  const session = getSessionById(callId);

  if (!session) {
    return res.status(404).json({ error: 'Call session not found' });
  }
  if (!deviceId || session.deviceId !== deviceId) {
    return res.status(403).json({ error: 'Access denied for this device session.' });
  }

  session.status = 'completed';
  session.pendingDigits = undefined;
  session.activeCue = undefined;
  session.completedAt = new Date().toISOString();

  addSessionEvent(session, {
    type: 'call-state',
    title: 'Call Terminated by Dashboard Operator',
    description: 'Operator pressed End Call button in web console.',
  });

  session.holdMusicActive = false;
  if (session.isSimulated) {
    endSimulatedCall(session.id);
  } else {
    await terminateCarrierCall(session, customTwilio, carriersConfig);
  }
  void finalizeCallRecording(session, customTwilio, carriersConfig);

  res.json({ success: true, session });
});

// Optional Gemini API endpoint for AI script optimization
app.post('/api/ai/enhance-script', async (req: Request, res: Response) => {
  try {
    const { prompt, useCase = 'appointment' } = req.body;
    const rawApiKey = (process.env.GEMINI_API_KEY || '').trim();
    const apiKey = rawApiKey && rawApiKey !== 'MY_GEMINI_API_KEY' ? rawApiKey : '';

    if (!apiKey) {
      return res.status(400).json({
        error: 'Gemini API key is not configured in environment. You can enter scripts manually.',
      });
    }

    const { GoogleGenAI } = await import('@google/genai');
    const ai = new GoogleGenAI({ apiKey });
    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: `You are an expert telephony UX scriptwriter. Create an outbound interactive phone call script with clear DTMF options.
User Request / Context: "${prompt}"
Use case category: "${useCase}".

Return ONLY valid JSON with this exact schema:
{
  "script": "The spoken voice prompt that will be read aloud to the recipient by text-to-speech. Must end with clear instructions like: Please press 1 to confirm, press 2 to reschedule, or press 9 to speak with an agent.",
  "keypadActions": {
    "1": "Short label for 1 (e.g. Confirmed)",
    "2": "Short label for 2 (e.g. Reschedule)",
    "9": "Short label for 9 (e.g. Support)"
  },
  "recommendedVoice": "Polly.Joanna" or "Polly.Matthew"
}`,
    });

    const text = response.text || '';
    const cleanJson = text.replace(/```json\n?|\n?```/g, '').trim();
    const parsed = JSON.parse(cleanJson);
    res.json(parsed);
  } catch (err: any) {
    console.error('AI script enhancement error:', err);
    res.status(500).json({ error: err.message || 'Failed to generate AI script' });
  }
});

// Per-device spoken prompts persistence (remembers last inputted prompts until changed again)
app.get('/api/prompts', (req: Request, res: Response) => {
  const deviceId = getRequestDeviceId(req);
  if (!deviceId) {
    return res.json({ prompts: null });
  }
  const saved = devicePromptsMap.get(deviceId) || null;
  res.json({ prompts: saved });
});

app.put('/api/prompts', (req: Request, res: Response) => {
  const deviceId = getRequestDeviceId(req);
  if (!deviceId) {
    return res.status(400).json({ error: 'Missing device session identifier.' });
  }
  const body = req.body || {};
  const saved = saveDevicePrompts(deviceId, {
    introGreeting: typeof body.introGreeting === 'string' ? body.introGreeting : undefined,
    script: typeof body.script === 'string' ? body.script : undefined,
    holdMessage: typeof body.holdMessage === 'string' ? body.holdMessage : undefined,
    invalidMessage: typeof body.invalidMessage === 'string' ? body.invalidMessage : undefined,
    successMessage: typeof body.successMessage === 'string' ? body.successMessage : undefined,
    voice: typeof body.voice === 'string' ? body.voice : undefined,
    numDigits: typeof body.numDigits === 'number' ? getEffectiveMaxDigits(body.numDigits) : undefined,
    verificationMode: body.verificationMode === 'auto' || body.verificationMode === 'manual' ? body.verificationMode : undefined,
    expectedCode: typeof body.expectedCode === 'string' ? body.expectedCode : undefined,
    maxAttempts: typeof body.maxAttempts === 'number' ? body.maxAttempts : undefined,
    updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : Date.now(),
  });
  res.json({ success: true, prompts: saved });
});

app.delete('/api/prompts', (req: Request, res: Response) => {
  const deviceId = getRequestDeviceId(req);
  if (deviceId && devicePromptsMap.has(deviceId)) {
    devicePromptsMap.delete(deviceId);
    try {
      const entries = Object.fromEntries(Array.from(devicePromptsMap.entries()).slice(-500));
      fs.writeFileSync(PROMPTS_CACHE_FILE, JSON.stringify(entries), 'utf8');
    } catch {
      // Ignore write error
    }
  }
  res.json({ success: true });
});

// Auto-discover reachable self-hosted Fonoster endpoints on the hosting server (strictly device-scoped, zero secrets returned)
app.get('/api/fonoster/discover', async (req: Request, res: Response) => {
  const deviceId = getRequestDeviceId(req);
  if (!deviceId) {
    return res.status(400).json({ error: 'Missing device session identifier.' });
  }
  // Clear any previously cached endpoints for this device so Auto-Detect always scans fresh
  for (const key of Array.from(deviceVerifiedFonosterEndpoints.keys())) {
    if (key.startsWith(`${deviceId}:`)) {
      deviceVerifiedFonosterEndpoints.delete(key);
    }
  }
  try {
    const queryOrigin = typeof req.query.origin === 'string' ? req.query.origin.trim() : undefined;
    const appBaseUrl = getPublicBaseUrl(req, queryOrigin);
    const discovery = await discoverFonosterEndpoints(appBaseUrl);
    res.json({
      ok: true,
      detectedEndpoints: discovery.detectedEndpoints,
      recommendedEndpoint: discovery.detectedEndpoints[0] || null,
      ports: discovery.ports,
    });
  } catch (err: any) {
    console.error('Fonoster discover error:', err);
    res.status(500).json({
      ok: false,
      detectedEndpoints: [],
      recommendedEndpoint: null,
      error: err?.message || 'Failed to scan for self-hosted Fonoster servers.',
    });
  }
});

// Verify Fonoster credentials and auto-sync Stream Voice App (strictly device-scoped, never persisted globally)
app.post('/api/fonoster/verify', async (req: Request, res: Response) => {
  const deviceId = getRequestDeviceId(req);
  if (!deviceId) {
    return res.status(400).json({ error: 'Missing device session identifier.' });
  }
  const { projectId, accessKeyId, accessKeySecret, appRef, endpoint, syncApp = true } = req.body || {};
  const cleanProjectId = String(projectId || '').trim();
  const cleanAccessKeyId = String(accessKeyId || '').trim();
  const cleanAccessKeySecret = String(accessKeySecret || '').trim();
  const cleanEndpoint = endpoint ? String(endpoint).trim() : undefined;
  if (!cleanProjectId || !cleanAccessKeyId || !cleanAccessKeySecret) {
    return res.status(400).json({
      error: 'Workspace Access Key ID, API Key Access Key ID, and API Key Secret are required.',
    });
  }
  const deviceEndpointKey = `${deviceId}:${cleanProjectId}:${cleanAccessKeyId}`;
  if (!cleanEndpoint) {
    deviceVerifiedFonosterEndpoints.delete(deviceEndpointKey);
  }
  try {
    const appBaseUrl = getPublicBaseUrl(req);
    const result = await verifyFonosterConnection(
      {
        projectId: cleanProjectId,
        accessKeyId: cleanAccessKeyId,
        accessKeySecret: cleanAccessKeySecret,
        appRef: appRef ? String(appRef).trim() : undefined,
        endpoint: cleanEndpoint,
      },
      appBaseUrl,
      Boolean(syncApp)
    );

    if (result.endpoint) {
      deviceVerifiedFonosterEndpoints.set(deviceEndpointKey, {
        endpoint: result.endpoint,
        appRef: result.syncedAppRef,
        source: result.endpointSource || 'auto-detected',
        updatedAt: Date.now(),
      });
    }

    res.json(result);
  } catch (err: any) {
    console.error('Fonoster verify error:', err);
    res.status(400).json({
      ok: false,
      error: err?.details || err?.message || 'Failed to authenticate with Fonoster.',
      needsSelfHostedEndpoint: Boolean(err?.needsSelfHostedEndpoint),
    });
  }
});

// Mount Vite in development or static dist in production, binding port 3000 immediately
function startServer() {
  let viteInstance: any = null;
  let viteReady: Promise<any> | null = null;

  if (!isProd) {
    app.use(async (req: Request, res: Response, next: NextFunction) => {
      try {
        const vite = viteInstance || (viteReady ? await viteReady : null);
        if (!vite) return next();
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`VoiceDrop Interactive server running on http://0.0.0.0:${PORT}`);
    // Pre-warm built-in zero-key local Whisper STT model automatically on startup
    setTimeout(() => {
      void warmSttEngine();
    }, 1500);
  });

  attachAudioMonitorServer(httpServer, {
    authorize: (callId, deviceId) => {
      const s = getSessionById(callId);
      return Boolean(s && s.deviceId === deviceId && (s.isSimulated || s.carrier === 'fonoster'));
    },
    onOperatorAudio: (callId, pcm16kBuffer) => {
      const s = getSessionById(callId);
      if (s && !s.isSimulated) {
        injectOperatorAudioFrame(callId, pcm16kBuffer);
      }
    },
    onMicStateChange: (callId, active) => {
      const s = getSessionById(callId);
      if (s?.isSimulated) {
        ensureSimulatedCallState(callId, s.voice);
        setSimulatedLiveMicActive(callId, active);
        if (active && s.holdMusicActive) {
          s.holdMusicActive = false;
        }
      } else {
        setFonosterLiveMicActive(callId, active);
      }
      if (s && !['completed', 'failed', 'busy', 'no-answer'].includes(s.status)) {
        addSessionEvent(s, {
          type: 'call-state',
          title: active
            ? 'Live Two-Way Mic Active (Speaking Directly to Caller)'
            : 'Live Two-Way Mic Muted',
          description: active
            ? 'Your microphone audio is streaming live into the call. Automated voice prompts & hold music paused.'
            : 'Microphone stream stopped.',
        });
      }
    },
  });

  attachFonosterVoiceServer(httpServer, {
    resolveSession: ({ callId, callRef, to }) => {
      if (callId) {
        const byId = getSessionById(callId);
        if (byId) return byId;
      }
      if (callRef) {
        const byRef = getSessionById(callRef);
        if (byRef) return byRef;
      }
      // Strip SIP URI wrapper if present (e.g., sip:+18473509138@host)
      const cleanedTo = String(to || '')
        .replace(/^sip:/i, '')
        .split('@')[0];
      const normTo = normalizeCallerId(cleanedTo);
      const activeStatuses = ['queued', 'initiating', 'ringing', 'in-progress', 'collecting-input', 'awaiting-operator'];
      if (normTo) {
        const byNumber = Array.from(sessions.values())
          .filter(
            (s) =>
              s.carrier === 'fonoster' &&
              s.to === normTo &&
              activeStatuses.includes(s.status)
          )
          .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
        if (byNumber) return byNumber;
      }
      // Last-resort fallback: attach to the single most recent unattached active Fonoster call (within 90s)
      const cutoff = Date.now() - 90_000;
      return Array.from(sessions.values())
        .filter(
          (s) =>
            s.carrier === 'fonoster' &&
            activeStatuses.includes(s.status) &&
            !getActiveFonosterState(s.id) &&
            new Date(s.createdAt).getTime() >= cutoff
        )
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
    },
    onSessionConnected: (session: CallSession, callRef: string) => {
      if (callRef && !session.providerCallSid) {
        session.providerCallSid = callRef;
        providerSidToCallId.set(callRef, session.id);
      }
      session.status = 'in-progress';
      session.answeredAt = session.answeredAt || new Date().toISOString();
      if (session.recordCall !== false) {
        session.recordingStatus = 'recording';
      }
      addSessionEvent(session, {
        type: 'call-state',
        title: 'Fonoster Voice Stream Connected',
        description: 'Raw audio stream active (Deepgram bypassed). Playing custom voice prompts & listening for keypad input.',
      });
    },
    onAmdResult: async (session: CallSession, status, rawLabel) => {
      await applyAmdResult(session, status, rawLabel);
    },
    onStartHumanGreeting: async (session: CallSession, state: FonosterSessionState) => {
      if (session.answeredBy === 'voicemail' && !session.humanPickedUpAfterVoicemail) {
        state.greetStarted = false;
        return;
      }
      session.promptsStarted = true;
      session.status = 'collecting-input';
      addSessionEvent(session, {
        type: 'playback',
        title: 'Immediate Pickup Greeting Played (Fonoster)',
        description: `Playing voice prompt: "${session.introGreeting}"`,
        data: { greeting: session.introGreeting, script: session.script },
      });
      const p1 = (session.introGreeting || '').trim();
      const p2 = (session.script || '').trim();
      const promptText = p1 && p2
        ? `${/[.!?]$/.test(p1) ? p1 : `${p1}.`} ${p2}`
        : p1 || p2;
      if (promptText) {
        // First 2 custom prompts (introGreeting + script) are strictly non-interruptible so recipient
        // speech NEVER cuts them off while live STT continues transcribing every word in parallel!
        const ok = await sayOnFonosterCall(session.id, promptText, {
          interruptible: false,
          preempt: true,
        });
        if (!ok && !state.transport.ended && session.answeredBy !== 'voicemail') {
          addSessionEvent(session, {
            type: 'error',
            title: 'Voice Prompt Audio Synthesis Failed',
            description:
              'VoiceDrop could not stream the voice prompt audio over Fonoster. Check server TTS logs.',
          });
        }
      }
    },
    onSpeechActivity: (session: CallSession, speaking: boolean) => {
      if (Boolean(session.isRecipientSpeaking) === speaking) return;
      session.isRecipientSpeaking = speaking;
      broadcastEvent(session.id, 'session-update', session);
    },
    onSpeechTurn: async (
      session: CallSession,
      text: string,
      confidence?: number,
      meta?: { utteranceId?: string; isFinal?: boolean }
    ) => {
      const wasVoicemail = session.answeredBy === 'voicemail';
      const ctx = wasVoicemail
        ? 'Voicemail'
        : session.status === 'awaiting-operator'
        ? 'On Hold'
        : 'Live Call';
      appendSpeechTranscript(session, text, confidence, ctx, meta);

      // Layer 1: Instant voicemail / human-like bot detection on BOTH live streaming partials AND final transcripts!
      if (!wasVoicemail) {
        if (session.answeredBy === 'voicemail') {
          return false;
        }
        const vmReason = detectInstantVoicemailSpeech(session, text, meta?.isFinal !== false);
        if (vmReason) {
          await applyAmdResult(session, 'voicemail', vmReason);
          return false;
        }
      } else {
        if (isVoicemailGreetingSpeech(text)) {
          session.voicemailGreetingComplete = true;
        }
        if (
          meta?.isFinal !== false &&
          !session.humanPickedUpAfterVoicemail &&
          checkHumanPickupOnVoicemail(session, text)
        ) {
          session.humanPickedUpAfterVoicemail = true;
          await applyAmdResult(session, 'human', 'speech_human_pickup');
          return true;
        }
      }
      return false;
    },
    onDigitsSubmitted: async (
      session: CallSession,
      digits: string,
      submittedViaPound: boolean,
      state: FonosterSessionState
    ) => {
      session.submittedViaPound = submittedViaPound;
      if (session.verificationMode === 'manual') {
        session.pendingDigits = digits;
        session.codeStatus = 'awaiting_operator';
        session.status = 'awaiting-operator';
        session.operatorDecision = 'pending';
        addSessionEvent(session, {
          type: 'dtmf',
          title: `Keypad Input Captured: [${digits}]${submittedViaPound ? ' (#)' : ''}`,
          description: `Awaiting operator review. Playing hold message.`,
          data: { digits, submittedViaPound },
        });
        const holdMsg =
          session.holdMessage || 'Kindly hold while your information is being processed.';
        const spoken = await sayOnFonosterCall(session.id, holdMsg, {
          interruptible: false,
          preempt: true,
        });
        if (spoken) {
          launchHoldMusicWithTelemetry(session);
        }
        return;
      }

      const expected = (session.expectedCode || '').trim();
      if (!expected || digits === expected) {
        session.capturedDigits = digits;
        session.pendingDigits = undefined;
        session.codeStatus = 'valid';
        session.status = 'completed';
        session.completedAt = new Date().toISOString();
        addSessionEvent(session, {
          type: 'dtmf',
          title: `Code Verified Automatically: [${digits}]`,
          description: 'Playing confirmation message and ending call.',
          data: { digits, submittedViaPound },
        });
        const okMsg =
          session.successMessage ||
          'Thank you. Your code has been verified successfully. Goodbye.';
        await sayOnFonosterCall(session.id, okMsg, { interruptible: false, preempt: true });
        await hangupFonosterCall(session.id);
        void finalizeCallRecording(session);
      } else {
        session.attempts = (session.attempts || 0) + 1;
        session.lastInvalidDigits = digits;
        const maxAtt = session.maxAttempts || 3;
        if (session.attempts >= maxAtt) {
          session.codeStatus = 'max_exceeded';
          session.status = 'completed';
          session.completedAt = new Date().toISOString();
          addSessionEvent(session, {
            type: 'error',
            title: `Max Attempts Reached (${session.attempts}/${maxAtt}): [${digits}]`,
            description: 'Maximum retry attempts reached. Ending call.',
          });
          await sayOnFonosterCall(session.id, 'Maximum attempts reached. Goodbye.', {
            interruptible: false,
            preempt: true,
          });
          await hangupFonosterCall(session.id);
          void finalizeCallRecording(session);
        } else {
          session.codeStatus = 'invalid';
          state.digitBuffer = '';
          addSessionEvent(session, {
            type: 'error',
            title: `Invalid Input (Attempt ${session.attempts}/${maxAtt}): [${digits}]`,
            description: 'Prompting caller to re-enter input.',
          });
          const retryMsg =
            session.invalidMessage ||
            'That code is incorrect. Please re-enter your code now, followed by the pound sign.';
          await sayOnFonosterCall(session.id, retryMsg, { interruptible: true, preempt: true });
        }
      }
    },
    onLocalRecordingReady: async (
      session: CallSession,
      wavBuffer: Buffer,
      durationSec: number
    ) => {
      if (session.recordCall === false || !wavBuffer || wavBuffer.length < 256) return;
      inFlightLocalRecordings.add(session.id);
      try {
        const safeId = session.id.replace(/[^a-zA-Z0-9_-]/g, '');
        const mp3OutPath = path.join(RECORDINGS_DIR, `${safeId}.mp3`);
        const transcoded = await transcodeToCompactHdMp3(wavBuffer, 'wav', mp3OutPath);
        if (transcoded.ok) {
          markRecordingCompleted(
            session,
            mp3OutPath,
            'mp3',
            transcoded.durationSec || durationSec
          );
          return;
        }
        // Instant WAV fallback if ffmpeg is unavailable
        const wavOutPath = path.join(RECORDINGS_DIR, `${safeId}.wav`);
        fs.writeFileSync(wavOutPath, wavBuffer);
        markRecordingCompleted(session, wavOutPath, 'wav', durationSec);
      } finally {
        inFlightLocalRecordings.delete(session.id);
      }
    },
    onMediaStalled: (session: CallSession) => {
      // Trigger an immediate on-demand Fonoster CDR check so recipient hangup reflects in < 1s
      fonosterImmediateCdrCheckers.get(session.id)?.();
    },
    onSessionError: (session: CallSession, err) => {
      addSessionEvent(session, {
        type: 'error',
        title: 'Fonoster Audio Stream Notice',
        description: err?.message
          ? `AppBridge reported [${err.code || 'error'}]: ${err.message}`
          : 'AppBridge reported a stream error.',
        data: err,
      });
    },
    onSessionEnded: async (session: CallSession, reason: string) => {
      fonosterImmediateCdrCheckers.delete(session.id);
      session.isRecipientSpeaking = false;
      if (Array.isArray(session.speechTranscripts)) {
        for (const t of session.speechTranscripts) {
          if (t.isPartial) t.isPartial = false;
        }
      }
      if (!['completed', 'failed', 'busy', 'no-answer'].includes(session.status)) {
        session.status = 'completed';
        session.completedAt = new Date().toISOString();
        if (session.answeredAt) {
          session.duration = Math.max(
            1,
            Math.round((Date.now() - new Date(session.answeredAt).getTime()) / 1000)
          );
        }
        addSessionEvent(session, {
          type: 'call-state',
          title: 'Call Completed (Fonoster)',
          description: `Voice stream closed (${reason}).`,
        });
      } else {
        broadcastEvent(session.id, 'session-update', session);
      }
      void finalizeCallRecording(session);
    },
    getMaxDigits: getEffectiveMaxDigits,
  });

  httpServer.on('error', (err) => {
    console.error('HTTP server error:', err);
  });

  if (!isProd) {
    const disableHmr = process.env.DISABLE_HMR === 'true';
    viteReady = import('vite')
      .then(({ createServer: createViteServer }) =>
        createViteServer({
          server: {
            middlewareMode: true,
            hmr: disableHmr ? false : { server: httpServer },
            ws: disableHmr ? false : undefined,
            watch: disableHmr ? null : {},
          } as any,
          appType: 'spa',
        })
      )
      .then((vite) => {
        viteInstance = vite;
        return vite;
      });

    viteReady.catch((err) => {
      console.error('Vite initialization error:', err);
    });
  }

  const shutdown = () => {
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 1500).unref();
  };

  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

startServer();
