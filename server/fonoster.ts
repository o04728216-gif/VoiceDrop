import type { Server as HttpServer } from 'http';
import crypto from 'crypto';
import dns from 'dns/promises';
import fs from 'fs';
import { createRequire } from 'module';
import net from 'net';
import os from 'os';
import path from 'path';
import { WebSocketServer, WebSocket } from 'ws';
import * as FonosterSDK from '@fonoster/sdk';
import {
  synthesizeTelephonyAudio,
  computeFrameRms,
  BiquadFilter,
  cleanSoftLimit,
  mulawToLinear,
  type TelephonyCodec,
  type TelephonyRate,
} from './tts.ts';
import {
  InboundSpeechTracker,
  StreamingPcm16kResampler,
  type SpeechTranscriptMeta,
} from './stt.ts';
import { LiveCallRecorder } from './callRecorder.ts';
import {
  broadcastMonitorAudio,
  closeMonitorSubscribers,
  hasMonitorSubscribers,
} from './audioMonitor.ts';
import { getHoldMusicTrack, scaleHoldMusicFrame } from './holdMusic.ts';

const requireFromHere = createRequire(import.meta.url);
let cachedGrpcModule: any = null;
let cachedCallsClientCtor: any = null;

// Fonoster createCallRequestSchema allows up to 120 seconds (default is 30s/60s).
// Standard 60s ring window (full 10-12 rings) lets carrier ringing finish naturally without ghost calls hanging for 2+ minutes.
const FONOSTER_RING_TIMEOUT_SECONDS = 60;
const FONOSTER_GRPC_KEEPALIVE_OPTIONS = {
  'grpc.keepalive_time_ms': 60000,
  'grpc.keepalive_timeout_ms': 20000,
  'grpc.keepalive_permit_without_calls': 0,
};

function loadGrpcFromSdk(): any {
  if (cachedGrpcModule) return cachedGrpcModule;
  try {
    const sdkEntry = requireFromHere.resolve('@fonoster/sdk');
    const requireFromSdk = createRequire(sdkEntry);
    cachedGrpcModule = requireFromSdk('@grpc/grpc-js');
    return cachedGrpcModule;
  } catch {
    try {
      cachedGrpcModule = requireFromHere('@grpc/grpc-js');
      return cachedGrpcModule;
    } catch {
      return null;
    }
  }
}

function loadCallsClientCtor(): any {
  if (cachedCallsClientCtor !== null) return cachedCallsClientCtor || null;
  try {
    const sdkEntry = requireFromHere.resolve('@fonoster/sdk');
    const callsGrpcPath = path.join(path.dirname(sdkEntry), 'generated/node/calls_grpc_pb.js');
    const callsGrpcMod = requireFromHere(callsGrpcPath);
    cachedCallsClientCtor = typeof callsGrpcMod?.CallsClient === 'function' ? callsGrpcMod.CallsClient : false;
    return cachedCallsClientCtor || null;
  } catch {
    cachedCallsClientCtor = false;
    return null;
  }
}

export interface FonosterCredentials {
  projectId: string; // Workspace Access Key ID (e.g. WO...)
  accessKeyId: string; // API Key Access Key ID (e.g. AP...)
  accessKeySecret: string;
  phoneNumber?: string;
  appRef?: string;
  endpoint?: string;
  preferredEndpoint?: string; // Soft fast-path hint in auto-detect mode (falls back to discovery if unreachable)
  allowInsecure?: boolean;
}

export interface FonosterStreamTransport {
  protocol: 'twilio' | 'fonoster';
  codec: TelephonyCodec;
  sampleRate: TelephonyRate;
  ended: boolean;
  sendAudioFrame: (frame: Buffer) => void;
  clearAudio: () => void;
  sendMark: (name: string) => Promise<{ cleared: boolean }>;
  hangup: () => Promise<void>;
}

export interface FonosterSessionState {
  transport: FonosterStreamTransport;
  callId: string;
  voice?: string;
  digitBuffer: string;
  greetStarted: boolean;
  amdResolved: boolean;
  playbackEpoch: number;
  isInterruptible: boolean;
  isStreamingAudio?: boolean;
  hasSentAudio: boolean;
  dtmfSeen?: boolean;
  liveMicActive?: boolean;
  liveMicRemainder?: Buffer;
  liveMicPcmRemainder?: Buffer;
  liveMicQueue?: Buffer[];
  liveMicPacerTimer?: ReturnType<typeof setTimeout>;
  liveMicPrebuffered?: boolean;
  liveMicInUnderrun?: boolean;
  liveMicLastSample?: number;
  liveMicNextFrameNs?: bigint;
  liveMicHp?: BiquadFilter;
  liveMicLp1?: BiquadFilter;
  liveMicLp2?: BiquadFilter;
  liveMicFracPos?: number;
  liveMicPrevSample?: number;
  holdMusicActive?: boolean;
  holdMusicEpoch?: number;
  amdFallbackTimer?: ReturnType<typeof setTimeout>;
  amdMaxWaitTimer?: ReturnType<typeof setTimeout>;
  pickupConfirmTimer?: ReturnType<typeof setTimeout>;
}

type FonosterTransportMode = 'tls' | 'tls-no-verify' | 'insecure';
export type FonosterEndpointSource = 'manual' | 'auto-detected' | 'env' | 'cloud';

const FONOSTER_DISCOVERY_PORTS = [8443, 8449, 50051, 443] as const;
const VERIFIED_ENDPOINT_CACHE_TTL_MS = 10 * 60 * 1000;

interface CachedEndpointEntry {
  endpoint: string;
  mode: FonosterTransportMode;
  source: FonosterEndpointSource;
  cachedAt: number;
}

const verifiedEndpointCache = new Map<string, CachedEndpointEntry>();

function isBlockedMetadataHost(host: string): boolean {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (
    clean === '169.254.169.254' ||
    clean === '169.254.170.2' ||
    clean === 'metadata.google.internal' ||
    clean === 'metadata.goog' ||
    clean === 'metadata' ||
    clean === 'fd00:ec2::254'
  ) {
    return true;
  }
  // Block link-local IPv4 range (169.254.0.0/16) used by cloud instance metadata services
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(clean)) {
    return true;
  }
  return false;
}

export function validateFonosterEndpoint(rawEndpoint: string): { valid: boolean; error?: string; cleaned?: string } {
  const parsed = parseDynamicEndpoint(rawEndpoint);
  if (!parsed.endpoint) {
    return { valid: false, error: 'Fonoster server address is empty.' };
  }
  if (/[\s\r\n\0]/.test(parsed.endpoint) || parsed.endpoint.length > 255) {
    return { valid: false, error: 'Invalid Fonoster server address format.' };
  }
  const { host, port } = extractHostAndPort(parsed.endpoint, parsed.scheme);
  if (!host || !/^[a-zA-Z0-9._:\-[\]]+$/.test(host) || !Number.isFinite(port) || port < 1 || port > 65535) {
    return { valid: false, error: `Invalid Fonoster server host or port: "${parsed.endpoint}".` };
  }
  if (isBlockedMetadataHost(host)) {
    return { valid: false, error: 'That server address is not permitted.' };
  }
  return { valid: true, cleaned: parsed.endpoint };
}

function buildCredentialCacheKey(
  workspaceKey: string,
  apiKeyId: string,
  apiKeySecret: string,
  explicitEndpoint: string
): string {
  return crypto
    .createHash('sha256')
    .update(`${workspaceKey}|${apiKeyId}|${apiKeySecret}|${explicitEndpoint.toLowerCase()}`)
    .digest('hex');
}

const activeFonosterCalls = new Map<string, FonosterSessionState>();

function parseDynamicEndpoint(raw?: string): {
  endpoint?: string;
  scheme?: string;
  inferredInsecure?: boolean;
} {
  if (!raw || !raw.trim()) return {};
  const trimmed = raw.trim();
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  let inferredInsecure: boolean | undefined;
  let scheme = '';

  if (hasScheme) {
    const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*):\/\//i);
    scheme = schemeMatch ? schemeMatch[1].toLowerCase() : '';
    if (scheme === 'http' || scheme === 'grpc') {
      inferredInsecure = true;
    } else if (scheme === 'https' || scheme === 'grpcs') {
      inferredInsecure = false;
    }
    try {
      const parsable = trimmed.replace(/^grpcs?:\/\//i, 'https://');
      const parsed = new URL(parsable);
      return {
        endpoint: parsed.host || undefined,
        scheme,
        inferredInsecure,
      };
    } catch {
      const stripped = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0].trim();
      return { endpoint: stripped || undefined, scheme, inferredInsecure };
    }
  }

  const hostOnly = trimmed.split('/')[0].trim();
  return { endpoint: hostOnly || undefined };
}

function getOrderedTransportModes(
  explicitAllowInsecure?: boolean,
  inferredInsecure?: boolean,
  hasCustomEndpoint?: boolean
): FonosterTransportMode[] {
  const envAllow = (process.env.FONOSTER_ALLOW_INSECURE || '').trim().toLowerCase();
  const nodeTlsRelaxed = (process.env.NODE_TLS_REJECT_UNAUTHORIZED || '').trim() === '0';

  const preferInsecure =
    explicitAllowInsecure === true ||
    envAllow === 'true' ||
    envAllow === '1' ||
    (explicitAllowInsecure === undefined && envAllow === '' && inferredInsecure === true);

  if (preferInsecure) {
    return ['insecure', 'tls-no-verify', 'tls'];
  }
  if (nodeTlsRelaxed) {
    return ['tls-no-verify', 'insecure', 'tls'];
  }
  if (hasCustomEndpoint) {
    return ['tls', 'tls-no-verify', 'insecure'];
  }
  return ['tls'];
}

function formatFonosterError(err: any): {
  summary: string;
  code?: number | string;
  details?: string;
  message?: string;
  cause?: string;
  metadata?: Record<string, any>;
} {
  const code = err?.code;
  const details = typeof err?.details === 'string' && err.details.trim() ? err.details.trim() : undefined;
  const message = typeof err?.message === 'string' && err.message.trim() ? err.message.trim() : undefined;
  const cause =
    err?.cause instanceof Error
      ? err.cause.message
      : err?.cause
      ? String(err.cause)
      : undefined;
  let metadata: Record<string, any> | undefined;
  try {
    if (err?.metadata && typeof err.metadata.getMap === 'function') {
      metadata = err.metadata.getMap();
    }
  } catch {
    // Ignore metadata extraction errors
  }

  const baseText = details || message || String(err || 'Unknown Fonoster error');
  const codePrefix = code !== undefined && code !== null ? `[gRPC code=${code}] ` : '';
  const causeSuffix = cause && !baseText.includes(cause) ? ` (cause: ${cause})` : '';
  return {
    summary: `${codePrefix}${baseText}${causeSuffix}`.trim(),
    code,
    details,
    message,
    cause,
    metadata,
  };
}

function attachKeepaliveCallsClient(client: FonosterSDK.Client): void {
  const CallsClientCtor = loadCallsClientCtor();
  if (!CallsClientCtor) return;
  const origGetCallsClient =
    typeof (client as any).getCallsClient === 'function'
      ? (client as any).getCallsClient.bind(client)
      : null;

  let cachedCallsClient: any = null;
  let cachedEndpoint: string | undefined;

  (client as any).__fonosterCloseCallsClient = () => {
    if (!cachedCallsClient) return;
    try {
      cachedCallsClient.close?.();
    } catch {}
    cachedCallsClient = null;
    cachedEndpoint = undefined;
  };

  (client as any).getCallsClient = () => {
    const currentEndpoint = (client as any).endpoint;
    if (cachedCallsClient && cachedEndpoint === currentEndpoint) {
      return cachedCallsClient;
    }
    if (cachedCallsClient) {
      try {
        cachedCallsClient.close?.();
      } catch {}
      cachedCallsClient = null;
    }
    try {
      cachedCallsClient = new CallsClientCtor(currentEndpoint, (client as any).channelCredentials, {
        interceptors: (client as any).interceptors,
        ...FONOSTER_GRPC_KEEPALIVE_OPTIONS,
      });
      cachedEndpoint = currentEndpoint;
      return cachedCallsClient;
    } catch {
      return origGetCallsClient ? origGetCallsClient() : null;
    }
  };
}

function buildClientWithTransport(
  workspaceKey: string,
  endpoint: string | undefined,
  mode: FonosterTransportMode
): FonosterSDK.Client {
  if (mode === 'insecure') {
    const client = new FonosterSDK.Client({
      accessKeyId: workspaceKey,
      ...(endpoint ? { endpoint } : {}),
      allowInsecure: true,
    });
    (client as any).__fonosterTransportMode = mode;
    attachKeepaliveCallsClient(client);
    return client;
  }

  const client = new FonosterSDK.Client({
    accessKeyId: workspaceKey,
    ...(endpoint ? { endpoint } : {}),
    allowInsecure: false,
  });
  (client as any).__fonosterTransportMode = mode;

  if (mode === 'tls-no-verify') {
    const grpc = loadGrpcFromSdk();
    if (grpc?.credentials?.createSsl) {
      const relaxedCreds = grpc.credentials.createSsl(null, null, null, {
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined,
      });
      // Close the initial default identityClient channel before swapping to relaxed TLS credentials
      try {
        (client as any).identityClient?.close?.();
      } catch {}
      (client as any).channelCredentials = relaxedCreds;
      if (typeof (client as any).getIdentityClient === 'function') {
        (client as any).identityClient = (client as any).getIdentityClient();
      }
    }
  }

  attachKeepaliveCallsClient(client);
  return client;
}

function extractHostAndPort(endpoint: string, scheme?: string): { host: string; port: number } {
  const cleaned = endpoint.trim();
  const ipv6Match = cleaned.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (ipv6Match) {
    return {
      host: ipv6Match[1],
      port: ipv6Match[2] ? Number(ipv6Match[2]) : scheme === 'http' ? 80 : 443,
    };
  }
  const lastColon = cleaned.lastIndexOf(':');
  if (lastColon > 0) {
    const portNum = Number(cleaned.slice(lastColon + 1));
    if (Number.isFinite(portNum) && portNum > 0 && portNum <= 65535) {
      return { host: cleaned.slice(0, lastColon), port: portNum };
    }
  }
  return { host: cleaned, port: scheme === 'http' ? 80 : 443 };
}

function probeTcpEndpoint(endpoint: string, scheme?: string, timeoutMs = 2500): Promise<string> {
  const { host, port } = extractHostAndPort(endpoint, scheme);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (msg: string) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {}
      resolve(msg);
    };

    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      finish(
        `TCP port ${host}:${port} is reachable, but gRPC/HTTP2 handshake failed (check that FONOSTER_ENDPOINT points to Fonoster's gRPC API port rather than an HTTP/1.1 web UI or non-gRPC proxy).`
      );
    });
    socket.once('timeout', () => {
      finish(`TCP connection to ${host}:${port} timed out after ${timeoutMs}ms (firewall/port unreachable).`);
    });
    socket.once('error', (err: any) => {
      const code = err?.code || err?.message || 'UNKNOWN';
      const dockerHint =
        host === 'localhost' || host === '127.0.0.1'
          ? ' Inside Docker/Coolify, localhost refers to the VoiceDrop container itself—use your server IP, domain, or Docker service name instead.'
          : '';
      finish(`TCP error connecting to ${host}:${port} (${code}).${dockerHint}`);
    });
  });
}

async function loginWithTimeout(
  client: FonosterSDK.Client,
  apiKeyId: string,
  apiKeySecret: string,
  timeoutMs = 7000
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.loginWithApiKey(apiKeyId, apiKeySecret),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr: any = new Error(`Connection timed out after ${timeoutMs}ms`);
          timeoutErr.code = 14;
          reject(timeoutErr);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function buildFonosterStreamUrl(appBaseUrl: string): string {
  const override = (process.env.FONOSTER_STREAM_URL || '').trim();
  if (override) {
    let normalized = override.replace(/\/+$/, '');
    if (normalized.startsWith('https://')) {
      normalized = `wss://${normalized.slice('https://'.length)}`;
    } else if (normalized.startsWith('http://')) {
      normalized = `ws://${normalized.slice('http://'.length)}`;
    } else if (!normalized.startsWith('ws://') && !normalized.startsWith('wss://')) {
      normalized = `wss://${normalized}`;
    }
    if (!normalized.includes('/api/fonoster/stream')) {
      normalized = `${normalized}/api/fonoster/stream`;
    }
    return normalized;
  }

  const clean = appBaseUrl.replace(/\/+$/, '');
  if (clean.startsWith('https://')) {
    return `wss://${clean.slice('https://'.length)}/api/fonoster/stream`;
  }
  if (clean.startsWith('http://')) {
    return `ws://${clean.slice('http://'.length)}/api/fonoster/stream`;
  }
  return `wss://${clean}/api/fonoster/stream`;
}

export function isLocalStreamUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return lower.includes('localhost') || lower.includes('127.0.0.1') || lower.includes('0.0.0.0');
}

export function isCookieGatedPreviewUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    (lower.includes('ais-dev-') || lower.includes('ais-pre-')) &&
    lower.includes('.run.app')
  );
}

function isAuthDeniedError(err: any): boolean {
  const msg = String(err?.details || err?.message || '').toLowerCase();
  return err?.code === 7 || msg.includes('invalid credentials') || msg.includes('permission_denied');
}

function isConnectionError(err: any): boolean {
  const msg = String(err?.details || err?.message || '').toLowerCase();
  return (
    err?.code === 14 ||
    err?.code === 4 ||
    msg.includes('no connection established') ||
    msg.includes('unavailable') ||
    msg.includes('timed out') ||
    msg.includes('econnrefused') ||
    msg.includes('econnreset') ||
    msg.includes('handshake') ||
    msg.includes('ssl') ||
    msg.includes('tls') ||
    msg.includes('cert')
  );
}

function isTcpPortOpen(host: string, port: number, timeoutMs = 850): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {}
      resolve(ok);
    };
    const sock = net.createConnection({ host, port });
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

function isPublicIpv4(ip: string): boolean {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  const parts = ip.split('.').map(Number);
  if (parts.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  return true;
}

function getLinuxDefaultGatewayIpv4(): string | null {
  try {
    if (process.platform !== 'linux') return null;
    const content = fs.readFileSync('/proc/net/route', 'utf8');
    const lines = content.trim().split('\n').slice(1);
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 3 && cols[1] === '00000000' && /^[0-9a-fA-F]{8}$/.test(cols[2])) {
        const hex = cols[2];
        const b1 = parseInt(hex.slice(6, 8), 16);
        const b2 = parseInt(hex.slice(4, 6), 16);
        const b3 = parseInt(hex.slice(2, 4), 16);
        const b4 = parseInt(hex.slice(0, 2), 16);
        const ip = `${b1}.${b2}.${b3}.${b4}`;
        if (ip !== '0.0.0.0' && !isBlockedMetadataHost(ip)) {
          return ip;
        }
      }
    }
  } catch {
    // Not on Linux or /proc/net/route unreadable
  }
  return null;
}

function getLocalInterfaceIpv4s(): { publicIps: string[]; privateIps: string[] } {
  const publicIps: string[] = [];
  const privateIps: string[] = [];
  try {
    const nets = os.networkInterfaces();
    for (const ifaces of Object.values(nets)) {
      if (!ifaces) continue;
      for (const iface of ifaces) {
        if (iface.family !== 'IPv4' || iface.internal) continue;
        const addr = iface.address;
        if (!addr || isBlockedMetadataHost(addr)) continue;
        if (isPublicIpv4(addr)) {
          if (!publicIps.includes(addr)) publicIps.push(addr);
        } else {
          if (!privateIps.includes(addr)) privateIps.push(addr);
        }
      }
    }
  } catch {
    // Ignore interface lookup failures
  }
  return { publicIps, privateIps };
}

async function extractDynamicCoHosts(appBaseUrl?: string): Promise<string[]> {
  const hosts: string[] = [];
  const addHost = (h?: string | null) => {
    const clean = (h || '').trim().toLowerCase();
    if (!clean || isBlockedMetadataHost(clean)) return;
    if (!hosts.includes(clean)) hosts.push(clean);
  };

  let isManagedCloudPreview = false;
  if (appBaseUrl) {
    try {
      const parsed = new URL(appBaseUrl);
      const hostname = parsed.hostname.toLowerCase();
      // Managed cloud previews (e.g. *.run.app) do not co-host a self-hosted Fonoster server
      if (hostname.endsWith('.run.app')) {
        isManagedCloudPreview = true;
      } else {
        // 1. Extract IPv4 from raw IP or wildcard DNS domains (e.g. app.1.2.3.4.sslip.io or app.1-2-3-4.nip.io)
        const dotIpMatch = hostname.match(/(?:^|\.)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?:\.(?:sslip|nip|xip)\.io)?$/);
        if (dotIpMatch) {
          addHost(dotIpMatch[1]);
        } else {
          const dashIpMatch = hostname.match(/(?:^|\.)(\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3})\.(?:sslip|nip|xip)\.io$/);
          if (dashIpMatch) {
            addHost(dashIpMatch[1].replace(/-/g, '.'));
          }
        }

        // 2. Live DNS A-record resolution of the VoiceDrop deployment domain -> resolves live VPS public IPv4!
        if (
          hostname !== 'localhost' &&
          hostname !== '127.0.0.1' &&
          !/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)
        ) {
          try {
            const dnsRes = await Promise.race([
              dns.lookup(hostname, { all: true, family: 4 }),
              new Promise<never>((_, reject) => setTimeout(() => reject(new Error('dns timeout')), 1200)),
            ]);
            for (const rec of dnsRes) {
              if (rec?.address && isPublicIpv4(rec.address)) {
                addHost(rec.address);
              }
            }
          } catch {
            // Ignore DNS failure
          }

          addHost(hostname);

          // Also check common sibling subdomain (e.g., fonoster.<root-domain>) when VoiceDrop runs on a custom domain
          const labels = hostname.split('.');
          if (labels.length >= 2 && !hostname.endsWith('.sslip.io') && !hostname.endsWith('.nip.io')) {
            const rootDomain = labels.slice(-2).join('.');
            if (labels[0] !== 'fonoster') {
              addHost(`fonoster.${rootDomain}`);
            }
          }
        }
      }
    } catch {
      // Ignore invalid URL
    }
  }

  if (isManagedCloudPreview) {
    return [];
  }

  // 3. Public IPv4 assigned directly to host network interfaces
  const { publicIps } = getLocalInterfaceIpv4s();
  for (const ip of publicIps) addHost(ip);

  // 4. Docker/Coolify host gateway IP (reaches host-bound Fonoster ports like :8443/:8449 from inside a container)
  const gatewayIp = getLinuxDefaultGatewayIpv4();
  if (gatewayIp) addHost(gatewayIp);

  // 5. Standard Docker / Coolify co-host service aliases & loopback
  addHost('host.docker.internal');
  addHost('apiserver');
  addHost('fonoster');
  addHost('fonoster-apiserver');
  addHost('127.0.0.1');

  return hosts;
}

async function discoverOpenCoHostedEndpoints(appBaseUrl?: string): Promise<string[]> {
  const hosts = await extractDynamicCoHosts(appBaseUrl);
  if (hosts.length === 0) return [];

  // Probe ports in priority order: 8443 & 8449 (standard self-hosted TLS gRPC), 50051 (internal gRPC), 443 (reverse proxy)
  const candidates: Array<{ host: string; port: number; priority: number }> = [];
  hosts.forEach((host, hostIdx) => {
    FONOSTER_DISCOVERY_PORTS.forEach((port, portIdx) => {
      // Prefer dedicated Fonoster ports (8443, 8449, 50051) before shared port 443,
      // and prefer public IP / domain names before container gateway / loopback
      const priority = portIdx * 100 + hostIdx;
      candidates.push({ host, port, priority });
    });
  });

  const results = await Promise.all(
    candidates.map(async (c) => ({
      endpoint: `${c.host}:${c.port}`,
      priority: c.priority,
      open: await isTcpPortOpen(c.host, c.port, 850),
    }))
  );

  return results
    .filter((r) => r.open)
    .sort((a, b) => a.priority - b.priority)
    .map((r) => r.endpoint);
}

export async function discoverFonosterEndpoints(appBaseUrl?: string): Promise<{
  detectedEndpoints: string[];
  probedHosts: string[];
  ports: number[];
}> {
  const probedHosts = await extractDynamicCoHosts(appBaseUrl);
  const detectedEndpoints = await discoverOpenCoHostedEndpoints(appBaseUrl);
  return {
    detectedEndpoints,
    probedHosts,
    ports: [...FONOSTER_DISCOVERY_PORTS],
  };
}

function hasExplicitPort(endpoint: string): boolean {
  const cleaned = endpoint.trim();
  if (/^\[[^\]]+\]:\d+$/.test(cleaned)) return true;
  const lastColon = cleaned.lastIndexOf(':');
  if (lastColon <= 0) return false;
  const portNum = Number(cleaned.slice(lastColon + 1));
  return Number.isFinite(portNum) && portNum > 0 && portNum <= 65535;
}

export async function createAuthenticatedFonosterClient(
  creds: FonosterCredentials,
  appBaseUrl?: string
): Promise<FonosterSDK.Client> {
  let workspaceKey = (creds.projectId || '').trim();
  let apiKeyId = (creds.accessKeyId || '').trim();
  const apiKeySecret = (creds.accessKeySecret || '').trim();

  if (!workspaceKey) {
    throw new Error('Fonoster Workspace Access Key ID (WO...) is required.');
  }
  if (!apiKeyId || !apiKeySecret) {
    throw new Error('Fonoster API Key Access Key ID (AP...) and API Key Secret are required.');
  }

  // Auto-correct if user accidentally placed AP... in Workspace ID and WO... in API Key ID
  if (/^AP/i.test(workspaceKey) && /^WO/i.test(apiKeyId)) {
    const tmp = workspaceKey;
    workspaceKey = apiKeyId;
    apiKeyId = tmp;
  }

  // Keep user-configured endpoint strictly separate from process.env so a stale env var NEVER hijacks calls!
  const explicitRaw = (creds.endpoint || '').trim();
  let explicitEndpoint: string | undefined;
  let explicitScheme: string | undefined;
  let explicitInferredInsecure: boolean | undefined;

  if (explicitRaw) {
    const validation = validateFonosterEndpoint(explicitRaw);
    if (!validation.valid) {
      throw new Error(validation.error || 'Invalid Fonoster server address.');
    }
    const parsedExplicit = parseDynamicEndpoint(explicitRaw);
    explicitEndpoint = parsedExplicit.endpoint;
    explicitScheme = parsedExplicit.scheme;
    explicitInferredInsecure = parsedExplicit.inferredInsecure;
  }

  const envRaw = (
    process.env.FONOSTER_ENDPOINT ||
    process.env.FONOSTER_URL ||
    process.env.FONOSTER_BASE_URL ||
    ''
  ).trim();
  const parsedEnv = envRaw ? parseDynamicEndpoint(envRaw) : {};
  const envEndpoint =
    parsedEnv.endpoint && validateFonosterEndpoint(parsedEnv.endpoint).valid
      ? parsedEnv.endpoint
      : undefined;

  const isSelfHostedWorkspaceId = /^WO0{32}$/i.test(workspaceKey);
  const cacheKey = buildCredentialCacheKey(workspaceKey, apiKeyId, apiKeySecret, explicitEndpoint || '');

  // Helper to try authenticating against a single target endpoint across ordered transport modes
  const tryEndpoint = async (
    targetEp: string | undefined,
    modesToTry: FonosterTransportMode[],
    source: FonosterEndpointSource,
    timeoutMs = 7000
  ): Promise<{ client?: FonosterSDK.Client; err?: any; actualEp?: string; triedModes: string[] }> => {
    const triedModes: string[] = [];
    let lastAttemptErr: any = null;
    let actualEp = targetEp;

    for (const mode of modesToTry) {
      const client = buildClientWithTransport(workspaceKey, targetEp, mode);
      actualEp = ((client as any).endpoint as string | undefined) || targetEp;
      triedModes.push(mode);
      try {
        await loginWithTimeout(client, apiKeyId, apiKeySecret, timeoutMs);
        (client as any).__fonosterTransportMode = mode;
        (client as any).__fonosterResolvedEndpoint = actualEp;
        (client as any).__fonosterEndpointSource = source;
        if (actualEp) {
          verifiedEndpointCache.set(cacheKey, {
            endpoint: actualEp,
            mode,
            source,
            cachedAt: Date.now(),
          });
        }
        console.log(
          `[Fonoster Auth] Connected endpoint=${actualEp || 'default'} source=${source} transport=${mode} workspace=${workspaceKey.slice(0, 8)}...`
        );
        return { client, actualEp, triedModes };
      } catch (err: any) {
        try {
          (client as any).identityClient?.close?.();
        } catch {}
        lastAttemptErr = err;
        if (!isConnectionError(err)) {
          break;
        }
      }
    }
    return { err: lastAttemptErr, actualEp, triedModes };
  };

  // Fast path: reuse recently verified endpoint for these exact credentials (and explicit setting)
  const cached = verifiedEndpointCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < VERIFIED_ENDPOINT_CACHE_TTL_MS) {
    const fastAttempt = await tryEndpoint(cached.endpoint, [cached.mode], cached.source, 5000);
    if (fastAttempt.client) {
      return fastAttempt.client;
    }
    // Cached endpoint became unreachable or rejected keys — evict and run full resolution
    verifiedEndpointCache.delete(cacheKey);
  }

  const triedEndpoints: string[] = [];
  const allTriedModes: string[] = [];
  let lastErr: any = null;
  let resolvedPrimaryEp = explicitEndpoint;

  // =========================================================================
  // CASE A: Explicit server address entered by the user/device
  // STRICTLY honor this host — NEVER silently redirect to a stale env IP!
  // =========================================================================
  if (explicitEndpoint) {
    const modes = getOrderedTransportModes(creds.allowInsecure, explicitInferredInsecure, true);

    if (hasExplicitPort(explicitEndpoint)) {
      triedEndpoints.push(explicitEndpoint);
      const attempt = await tryEndpoint(explicitEndpoint, modes, 'manual');
      if (attempt.client) return attempt.client;
      allTriedModes.push(...attempt.triedModes);
      lastErr = attempt.err;
    } else {
      // User provided host without port (e.g. "your-server-ip" or "fonoster.mydomain.com"):
      // Probe standard Fonoster ports on THAT EXACT HOST in parallel!
      const hostOnly = explicitEndpoint;
      const openPortResults = await Promise.all(
        FONOSTER_DISCOVERY_PORTS.map(async (port) => ({
          port,
          open: await isTcpPortOpen(hostOnly, port, 1100),
        }))
      );
      const portsToTry = openPortResults.filter((p) => p.open).map((p) => p.port);
      // If TCP probe returned nothing (e.g. slow firewall), still try 443 and 8443 directly
      if (portsToTry.length === 0) {
        portsToTry.push(8443, 8449, 443);
      }

      for (const port of portsToTry) {
        const withPort = `${hostOnly}:${port}`;
        triedEndpoints.push(withPort);
        const attempt = await tryEndpoint(withPort, modes, 'manual');
        if (attempt.client) return attempt.client;
        allTriedModes.push(...attempt.triedModes);
        lastErr = attempt.err;
        if (isAuthDeniedError(attempt.err)) {
          break;
        }
      }
    }

    if (isAuthDeniedError(lastErr)) {
      throw new Error(
        `Invalid credentials rejected by ${triedEndpoints.join(', ')}. Verify your Workspace Access Key ID (WO...), API Key ID (AP...), and API Key Secret match an active key on that server.`
      );
    }

    if (isConnectionError(lastErr)) {
      const targetEp = triedEndpoints[0] || explicitEndpoint;
      const tcpDiag = await probeTcpEndpoint(targetEp, explicitScheme);
      const detail = lastErr?.details || lastErr?.message || 'gRPC connection failed';
      throw new Error(
        `Could not establish gRPC connection to ${targetEp} (tried ${Array.from(new Set(allTriedModes)).join(', ')}). ${tcpDiag || detail}`
      );
    }

    throw lastErr;
  }

  // =========================================================================
  // CASE B: Auto-Detect Mode (no manual endpoint typed in Carrier Settings)
  // 0. If caller supplied a soft preferredEndpoint hint (e.g. from this device's recent verify),
  //    try it fast first; if unreachable or stale, fall straight into live auto-discovery!
  // 1. Auto-discover live co-hosted Fonoster across ports 8443, 8449, 50051, 443 FIRST
  //    (so a stale FONOSTER_ENDPOINT env var from an old server NEVER hijacks calls!)
  // 2. Try Fonoster Cloud default (unless self-hosted WO000... workspace)
  // 3. Fallback to FONOSTER_ENDPOINT env var only if live co-host discovery didn't match
  // =========================================================================
  const preferredRaw = (creds.preferredEndpoint || '').trim();
  if (preferredRaw) {
    const prefCheck = validateFonosterEndpoint(preferredRaw);
    if (prefCheck.valid && prefCheck.cleaned) {
      triedEndpoints.push(prefCheck.cleaned);
      const prefAttempt = await tryEndpoint(
        prefCheck.cleaned,
        ['tls-no-verify', 'insecure', 'tls'],
        'auto-detected',
        4000
      );
      if (prefAttempt.client) return prefAttempt.client;
      allTriedModes.push(...prefAttempt.triedModes);
      if (prefAttempt.err) lastErr = prefAttempt.err;
    }
  }

  const discovered = await discoverOpenCoHostedEndpoints(appBaseUrl);
  for (const discEp of discovered) {
    if (triedEndpoints.includes(discEp)) continue;
    triedEndpoints.push(discEp);
    const attempt = await tryEndpoint(
      discEp,
      ['tls-no-verify', 'insecure', 'tls'],
      'auto-detected',
      3500
    );
    if (attempt.client) return attempt.client;
    allTriedModes.push(...attempt.triedModes);
    if (attempt.err) lastErr = attempt.err;
  }

  // Try Fonoster Cloud default (when not strictly the default self-hosted WO000... workspace)
  if (!isSelfHostedWorkspaceId) {
    const cloudModes = getOrderedTransportModes(creds.allowInsecure, undefined, false);
    const cloudAttempt = await tryEndpoint(undefined, cloudModes, 'cloud');
    if (cloudAttempt.client) return cloudAttempt.client;
    if (cloudAttempt.actualEp && !triedEndpoints.includes(cloudAttempt.actualEp)) {
      triedEndpoints.push(cloudAttempt.actualEp);
    }
    if (!resolvedPrimaryEp && cloudAttempt.actualEp) {
      resolvedPrimaryEp = cloudAttempt.actualEp;
    }
    allTriedModes.push(...cloudAttempt.triedModes);
    lastErr = cloudAttempt.err;

    if (isAuthDeniedError(lastErr) && resolvedPrimaryEp && /\.ai$/i.test(resolvedPrimaryEp)) {
      const siblingEndpoint = resolvedPrimaryEp.replace(/\.ai$/i, '.com');
      triedEndpoints.push(siblingEndpoint);
      const siblingAttempt = await tryEndpoint(siblingEndpoint, [cloudModes[0] || 'tls'], 'cloud');
      if (siblingAttempt.client) return siblingAttempt.client;
    }
  }

  // Fallback to deployment env var (e.g. when Fonoster lives on a separate remote VPS)
  if (envEndpoint && !triedEndpoints.includes(envEndpoint)) {
    const envModes = getOrderedTransportModes(creds.allowInsecure, parsedEnv.inferredInsecure, true);
    if (hasExplicitPort(envEndpoint)) {
      triedEndpoints.push(envEndpoint);
      const envAttempt = await tryEndpoint(envEndpoint, envModes, 'env');
      if (envAttempt.client) return envAttempt.client;
      allTriedModes.push(...envAttempt.triedModes);
      if (envAttempt.err) lastErr = envAttempt.err;
    } else {
      for (const port of FONOSTER_DISCOVERY_PORTS) {
        const withPort = `${envEndpoint}:${port}`;
        if (triedEndpoints.includes(withPort)) continue;
        if (await isTcpPortOpen(envEndpoint, port, 1000)) {
          triedEndpoints.push(withPort);
          const envAttempt = await tryEndpoint(withPort, envModes, 'env');
          if (envAttempt.client) return envAttempt.client;
          allTriedModes.push(...envAttempt.triedModes);
          if (envAttempt.err) lastErr = envAttempt.err;
        }
      }
    }
  }

  // Final attempt against Fonoster Cloud even for WO000... if nothing else connected
  if (isSelfHostedWorkspaceId && !triedEndpoints.some((e) => e.includes('fonoster.'))) {
    const cloudModes = getOrderedTransportModes(creds.allowInsecure, undefined, false);
    const cloudAttempt = await tryEndpoint(undefined, cloudModes, 'cloud');
    if (cloudAttempt.client) return cloudAttempt.client;
    if (cloudAttempt.actualEp) triedEndpoints.push(cloudAttempt.actualEp);
    if (cloudAttempt.err && !lastErr) lastErr = cloudAttempt.err;
  }

  if (isAuthDeniedError(lastErr)) {
    const targetSummary = triedEndpoints.length ? triedEndpoints.join(', ') : 'auto-detected servers';
    const err: any = new Error(
      `Invalid credentials on ${targetSummary}. Enter your self-hosted Fonoster server address (e.g. your-server-ip:8443) or click Auto-Detect Server in Carrier Settings.`
    );
    err.needsSelfHostedEndpoint = true;
    throw err;
  }

  if (isConnectionError(lastErr)) {
    const targetEp = triedEndpoints[0] || resolvedPrimaryEp || 'auto-detected endpoint';
    const tcpDiag = targetEp && targetEp !== 'auto-detected endpoint' ? await probeTcpEndpoint(targetEp) : '';
    const detail = lastErr?.details || lastErr?.message || 'gRPC connection failed';
    const err: any = new Error(
      `Could not establish gRPC connection to ${targetEp} (tried ${Array.from(new Set(allTriedModes)).join(', ')}). ${tcpDiag || detail}`
    );
    err.needsSelfHostedEndpoint = true;
    throw err;
  }

  throw lastErr || new Error('Could not locate a reachable Fonoster server. Enter your server address (e.g. your-server-ip:8443) in Carrier Settings.');
}

export async function ensureFonosterVoiceApp(
  client: FonosterSDK.Client,
  appBaseUrl: string,
  preferredAppRef?: string,
  recordCall = true
): Promise<{ appRef: string; streamUrl: string; created: boolean; updated: boolean }> {
  const appsApi = new FonosterSDK.Applications(client);
  const streamUrl = buildFonosterStreamUrl(appBaseUrl);
  const canSyncUrl = !isLocalStreamUrl(streamUrl);
  const recordingPolicy = recordCall ? ('on' as const) : ('off' as const);

  const listRes = await appsApi.listApplications({ pageSize: 50 });
  const existingApps = Array.isArray(listRes?.items) ? listRes.items : [];
  console.log(
    `[Fonoster Apps] Found ${existingApps.length} application(s) in workspace (streamUrl=${streamUrl}, canSyncUrl=${canSyncUrl}):`,
    existingApps.map((a) => ({ ref: a.ref, name: a.name, type: a.type, url: a.url }))
  );

  const tryUpdateStreamApp = async (target: any): Promise<boolean> => {
    if (!canSyncUrl) return false;
    const hasSpeechDefaults = Boolean(
      target.speech &&
        (target.speech.voice ||
          target.speech.language ||
          target.speech.sttModel ||
          target.speech.ttsModel)
    );
    const hasAmdEnabled = Boolean(target.amd?.enabled);
    const isTwilioProtocol = String(target.protocol || '').toLowerCase() === 'twilio';

    if (
      target.url === streamUrl &&
      target.recording === recordingPolicy &&
      isTwilioProtocol &&
      !hasSpeechDefaults &&
      !hasAmdEnabled
    ) {
      return false;
    }
    try {
      // Use protocol: 'twilio' and omit `speech`, `amd`, and `audio` so Fonoster completely
      // removes Deepgram / Aura 2 defaults (Speech -> None) and streams raw 8kHz μ-law audio
      // + DTMF directly over standard Twilio Media Streams WebSocket with zero Vendor Keys!
      await appsApi.updateApplication({
        ref: target.ref,
        name: target.name || 'VoiceDrop Stream',
        type: FonosterSDK.ApplicationType.STREAM,
        url: streamUrl,
        protocol: 'twilio',
        recording: recordingPolicy,
      });
      console.log(
        `[Fonoster Apps] Updated Stream app ref=${target.ref} -> ${streamUrl} (protocol=twilio, Speech/Deepgram completely removed)`
      );
      return true;
    } catch (updateErr: any) {
      console.warn(
        `[Fonoster Apps] Full updateApplication failed for ref=${target.ref}, retrying minimal Twilio STREAM update:`,
        formatFonosterError(updateErr)
      );
      try {
        await appsApi.updateApplication({
          ref: target.ref,
          name: target.name || 'VoiceDrop Stream',
          type: FonosterSDK.ApplicationType.STREAM,
          url: streamUrl,
          protocol: 'twilio',
        } as any);
        console.log(
          `[Fonoster Apps] Minimal Twilio updateApplication succeeded for ref=${target.ref}`
        );
        return true;
      } catch (minUpdateErr: any) {
        console.error(
          `[Fonoster Apps] updateApplication failed for ref=${target.ref}:`,
          formatFonosterError(minUpdateErr)
        );
        return false;
      }
    }
  };

  const trimmedPreferred = (preferredAppRef || '').trim();
  if (trimmedPreferred) {
    const matched = existingApps.find((a) => a.ref === trimmedPreferred);
    if (matched) {
      const updated =
        matched.type === FonosterSDK.ApplicationType.STREAM
          ? await tryUpdateStreamApp(matched)
          : false;
      return { appRef: matched.ref, streamUrl, created: false, updated };
    }
    console.warn(
      `[Fonoster Apps] Preferred appRef=${trimmedPreferred} not found in workspace applications; resolving automatically.`
    );
  }

  const managedName = existingApps.some(
    (a) => a.name === 'VoiceDrop Stream' && a.type !== FonosterSDK.ApplicationType.STREAM
  )
    ? 'VoiceDrop Voice Stream'
    : 'VoiceDrop Stream';
  const existingManaged = existingApps.find(
    (a) =>
      a.type === FonosterSDK.ApplicationType.STREAM &&
      (a.name === 'VoiceDrop Stream' ||
        a.name === 'VoiceDrop Voice Stream' ||
        (a.url && a.url.endsWith('/api/fonoster/stream')))
  );

  if (existingManaged) {
    const updated = await tryUpdateStreamApp(existingManaged);
    return { appRef: existingManaged.ref, streamUrl, created: false, updated };
  }

  if (!canSyncUrl) {
    const fallbackApp = existingApps.find((a) => a.type === FonosterSDK.ApplicationType.STREAM);
    if (fallbackApp?.ref) {
      return { appRef: fallbackApp.ref, streamUrl, created: false, updated: false };
    }
    throw new Error(
      'Cannot auto-create a Fonoster Stream Application with a localhost URL. Open the app via its public HTTPS URL or create a Stream application in Fonoster.'
    );
  }

  try {
    // Create Twilio-protocol Stream app so Fonoster has ZERO Deepgram / Speech dependency (Voice: None)
    const createdRes = await appsApi.createApplication({
      name: managedName,
      type: FonosterSDK.ApplicationType.STREAM,
      url: streamUrl,
      protocol: 'twilio',
      recording: recordingPolicy,
    });
    if (!createdRes?.ref) {
      throw new Error('Fonoster createApplication returned an empty application ref.');
    }
    console.log(
      `[Fonoster Apps] Auto-created Stream app ref=${createdRes.ref} url=${streamUrl} (protocol=twilio, Speech/Deepgram removed)`
    );
    return { appRef: createdRes.ref, streamUrl, created: true, updated: false };
  } catch (createErr: any) {
    console.warn(
      '[Fonoster Apps] Full createApplication failed, retrying minimal Twilio STREAM payload:',
      formatFonosterError(createErr)
    );
    try {
      const minimalRes = await appsApi.createApplication({
        name: managedName,
        type: FonosterSDK.ApplicationType.STREAM,
        url: streamUrl,
        protocol: 'twilio',
      } as any);
      if (minimalRes?.ref) {
        console.log(`[Fonoster Apps] Minimal Twilio createApplication succeeded ref=${minimalRes.ref}`);
        return { appRef: minimalRes.ref, streamUrl, created: true, updated: false };
      }
    } catch (minCreateErr: any) {
      console.error(
        '[Fonoster Apps] Minimal createApplication also failed:',
        formatFonosterError(minCreateErr)
      );
    }

    const fallbackStream = existingApps.find((a) => a.type === FonosterSDK.ApplicationType.STREAM && a.ref);
    if (fallbackStream?.ref) {
      console.warn(
        `[Fonoster Apps] Falling back to existing workspace STREAM app ref=${fallbackStream.ref} name=${fallbackStream.name}`
      );
      return { appRef: fallbackStream.ref, streamUrl, created: false, updated: false };
    }
    throw createErr;
  }
}

export async function verifyFonosterConnection(
  creds: FonosterCredentials,
  appBaseUrl: string,
  syncApp = true
) {
  const client = await createAuthenticatedFonosterClient(creds, appBaseUrl);
  const resolvedEndpoint =
    ((client as any).__fonosterResolvedEndpoint as string | undefined) ||
    ((client as any).endpoint as string | undefined);
  const endpointSource =
    ((client as any).__fonosterEndpointSource as FonosterEndpointSource | undefined) || 'auto-detected';
  const transportMode =
    ((client as any).__fonosterTransportMode as FonosterTransportMode | undefined) || 'tls';
  const appsApi = new FonosterSDK.Applications(client);
  const numbersApi = new FonosterSDK.Numbers(client);

  let syncedAppRef = (creds.appRef || '').trim() || undefined;
  let appAction: 'created' | 'updated' | 'existing' | 'none' = 'none';
  const streamUrl = buildFonosterStreamUrl(appBaseUrl);

  if (syncApp) {
    const ensured = await ensureFonosterVoiceApp(client, appBaseUrl, syncedAppRef, true);
    syncedAppRef = ensured.appRef;
    appAction = ensured.created ? 'created' : ensured.updated ? 'updated' : 'existing';
  }

  const [appsRes, numbersRes] = await Promise.all([
    appsApi.listApplications({ pageSize: 50 }).catch(() => ({ items: [] })),
    numbersApi.listNumbers({ pageSize: 50 }).catch(() => ({ items: [] })),
  ]);

  const applications = (appsRes?.items || []).map((a) => ({
    ref: a.ref,
    name: a.name,
    type: a.type,
    url: a.url,
    recording: a.recording,
    amdEnabled: Boolean(a.amd?.enabled),
  }));

  const numbers = (numbersRes?.items || []).map((n) => ({
    ref: n.ref,
    name: n.name,
    telUrl: n.telUrl,
    appRef: n.appRef,
  }));

  const warning = isLocalStreamUrl(streamUrl)
    ? 'Server is currently addressed via localhost; Fonoster requires a public wss:// URL to connect back to voice streams.'
    : isCookieGatedPreviewUrl(streamUrl)
    ? 'AI Studio preview URLs require browser login cookies and block external Fonoster WebSockets (HTTP 302). Deploy VoiceDrop to your public server (e.g. Coolify) or set FONOSTER_STREAM_URL so calls stay connected upon pickup.'
    : undefined;

  return {
    ok: true,
    endpoint: resolvedEndpoint,
    endpointSource,
    transportMode,
    streamUrl,
    syncedAppRef,
    appAction,
    applications,
    numbers,
    warning,
  };
}

function normalizeE164Strict(raw: string): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^tel:/i, '')
    .replace(/[\s\-().]/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('+')) return cleaned;
  return `+${cleaned}`;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr: any = new Error(`${label} timed out after ${timeoutMs}ms`);
          timeoutErr.code = 4; // gRPC DEADLINE_EXCEEDED
          reject(timeoutErr);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function dispatchFonosterOutboundCall(
  creds: FonosterCredentials,
  params: {
    from: string;
    to: string;
    callId: string;
    deviceId: string;
    appBaseUrl: string;
    recordCall: boolean;
  }
) {
  const cleanFrom = normalizeE164Strict(params.from || creds.phoneNumber || '');
  const cleanTo = normalizeE164Strict(params.to);

  if (!/^\+\d{7,15}$/.test(cleanFrom)) {
    throw new Error(`Invalid Fonoster Caller ID E.164 phone number: "${params.from}"`);
  }
  if (!/^\+\d{7,15}$/.test(cleanTo)) {
    throw new Error(`Invalid destination E.164 phone number: "${params.to}"`);
  }

  const client = await createAuthenticatedFonosterClient(creds, params.appBaseUrl);
  const resolvedEndpoint =
    ((client as any).__fonosterResolvedEndpoint as string | undefined) ||
    ((client as any).endpoint as string | undefined);
  const endpointSource =
    ((client as any).__fonosterEndpointSource as FonosterEndpointSource | undefined) || 'auto-detected';
  const transportMode =
    ((client as any).__fonosterTransportMode as FonosterTransportMode | undefined) || 'tls';

  const { appRef, streamUrl, created, updated } = await ensureFonosterVoiceApp(
    client,
    params.appBaseUrl,
    creds.appRef,
    params.recordCall
  );

  const cleanAppRef = String(appRef || '').trim();
  if (!cleanAppRef) {
    throw new Error(
      'Unable to resolve a valid Fonoster Voice Application ref (appRef) in your workspace.'
    );
  }

  let ringTimeoutSeconds = FONOSTER_RING_TIMEOUT_SECONDS;
  const createCallRequest = {
    from: cleanFrom,
    to: cleanTo,
    appRef: cleanAppRef,
    timeout: ringTimeoutSeconds,
    metadata: {
      callId: params.callId,
      deviceId: params.deviceId,
    },
  };

  console.log(
    '[Fonoster CreateCall] Sending gRPC Calls.CreateCall request:',
    JSON.stringify({
      endpoint: resolvedEndpoint || 'default',
      transportMode,
      workspaceId: (creds.projectId || '').trim(),
      from: createCallRequest.from,
      to: createCallRequest.to,
      appRef: createCallRequest.appRef,
      timeout: createCallRequest.timeout,
      metadata: createCallRequest.metadata,
      streamUrl,
    })
  );

  const callsApi = new FonosterSDK.Calls(client);
  let createdCall: Awaited<ReturnType<FonosterSDK.Calls['createCall']>>;
  try {
    createdCall = await withTimeout(
      callsApi.createCall(createCallRequest),
      20000,
      'Fonoster Calls.CreateCall'
    );
  } catch (err: any) {
    const diag = formatFonosterError(err);
    const isTimeoutValidationErr =
      diag.code === 3 && /timeout/i.test(`${diag.details || ''} ${diag.message || ''}`);

    if (isTimeoutValidationErr && createCallRequest.timeout > 60) {
      ringTimeoutSeconds = 60;
      const fallbackRequest = { ...createCallRequest, timeout: ringTimeoutSeconds };
      console.warn(
        `[Fonoster CreateCall] Server rejected timeout=${createCallRequest.timeout}s (${diag.summary}); retrying with timeout=60s.`
      );
      try {
        createdCall = await withTimeout(
          callsApi.createCall(fallbackRequest),
          20000,
          'Fonoster Calls.CreateCall'
        );
      } catch (fallbackErr: any) {
        const fallbackDiag = formatFonosterError(fallbackErr);
        console.error(
          '[Fonoster CreateCall] gRPC Calls.CreateCall FAILED (60s fallback):',
          JSON.stringify({
            endpoint: resolvedEndpoint || 'default',
            transportMode,
            from: fallbackRequest.from,
            to: fallbackRequest.to,
            appRef: fallbackRequest.appRef,
            error: fallbackDiag,
          })
        );
        const wrapped: any = new Error(
          `Fonoster CreateCall rejected by ${resolvedEndpoint || 'server'}: ${fallbackDiag.summary}`
        );
        wrapped.code = fallbackDiag.code;
        wrapped.details = fallbackDiag.details;
        wrapped.cause = fallbackErr;
        throw wrapped;
      }
    } else {
      console.error(
        '[Fonoster CreateCall] gRPC Calls.CreateCall FAILED:',
        JSON.stringify({
          endpoint: resolvedEndpoint || 'default',
          transportMode,
          from: createCallRequest.from,
          to: createCallRequest.to,
          appRef: createCallRequest.appRef,
          error: diag,
        })
      );
      const wrapped: any = new Error(
        `Fonoster CreateCall rejected by ${resolvedEndpoint || 'server'}: ${diag.summary}`
      );
      wrapped.code = diag.code;
      wrapped.details = diag.details;
      wrapped.cause = err;
      throw wrapped;
    }
  }

  const callRef = typeof createdCall?.ref === 'string' ? createdCall.ref.trim() : '';
  if (!callRef) {
    console.error(
      '[Fonoster CreateCall] Invalid response — empty call ref:',
      JSON.stringify({
        endpoint: resolvedEndpoint || 'default',
        transportMode,
        response: createdCall ? { ref: createdCall.ref } : null,
      })
    );
    throw new Error(
      `Fonoster server (${resolvedEndpoint || 'default'}) did not return a valid Call Ref from CreateCall.`
    );
  }

  console.log(
    '[Fonoster CreateCall] gRPC Calls.CreateCall ACCEPTED:',
    JSON.stringify({
      endpoint: resolvedEndpoint || 'default',
      transportMode,
      callRef,
      appRef: cleanAppRef,
      from: cleanFrom,
      to: cleanTo,
      timeout: ringTimeoutSeconds,
    })
  );

  const getCallRecord = async (ref: string) => {
    try {
      return await withTimeout(callsApi.getCall(ref), 5000, 'Fonoster Calls.GetCall');
    } catch (cdrErr: any) {
      console.warn(
        `[Fonoster GetCall] Could not fetch CDR for ref=${ref}:`,
        formatFonosterError(cdrErr)
      );
      return null;
    }
  };

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      if (typeof (client as any).__fonosterCloseCallsClient === 'function') {
        (client as any).__fonosterCloseCallsClient();
      }
    } catch {}
  };

  return {
    client,
    ref: callRef,
    statusStream: createdCall.statusStream,
    getCallRecord,
    close,
    appRef: cleanAppRef,
    endpoint: resolvedEndpoint,
    endpointSource,
    transportMode,
    streamUrl,
    ringTimeoutSeconds,
    appCreated: created,
    appUpdated: updated,
  };
}

export async function fetchFonosterRecording(
  creds: FonosterCredentials,
  callRef: string,
  appBaseUrl?: string
): Promise<{ buffer: Buffer; contentType: string } | null> {
  if (!callRef) return null;
  try {
    const client = await createAuthenticatedFonosterClient(creds, appBaseUrl);
    const recordsApi = new FonosterSDK.CallRecords(client);
    const rec = await recordsApi.getRecording(callRef);
    if (rec?.data && rec.data.byteLength > 128) {
      return {
        buffer: Buffer.from(rec.data),
        contentType: (rec.contentType || 'audio/wav').toLowerCase(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function getActiveFonosterState(callId: string): FonosterSessionState | undefined {
  return activeFonosterCalls.get(callId);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const FRAME_NS_20MS = 20_000_000n;
const MIN_PACED_GAP_MS = 12;

/**
 * Sleeps until a monotonic hrtime target without bursting catch-up packets after event-loop stalls.
 * Returns the updated next-frame monotonic timestamp.
 */
async function paceNextFrameNs(prevTargetNs: bigint, frameMs = 20): Promise<bigint> {
  const frameNs = BigInt(frameMs) * 1_000_000n;
  let targetNs = prevTargetNs + frameNs;
  const nowNs = process.hrtime.bigint();
  const waitMs = Number(targetNs - nowNs) / 1_000_000;

  if (waitMs > 1.5) {
    await sleepMs(waitMs);
    return targetNs;
  }
  if (waitMs < -40) {
    // Container/event-loop stall: re-anchor cleanly with a calm gap instead of bursting frames
    await sleepMs(MIN_PACED_GAP_MS);
    return process.hrtime.bigint();
  }
  // Never dump 2+ frames in the same tick; yield briefly so RTP gateways see steady spacing
  await sleepMs(MIN_PACED_GAP_MS);
  return process.hrtime.bigint();
}

function clearFonosterAmdTimers(state?: FonosterSessionState | null): void {
  if (!state) return;
  if (state.amdFallbackTimer) {
    clearTimeout(state.amdFallbackTimer);
    state.amdFallbackTimer = undefined;
  }
  if (state.amdMaxWaitTimer) {
    clearTimeout(state.amdMaxWaitTimer);
    state.amdMaxWaitTimer = undefined;
  }
  if (state.pickupConfirmTimer) {
    clearTimeout(state.pickupConfirmTimer);
    state.pickupConfirmTimer = undefined;
  }
}

export function stopFonosterPlayback(callId: string): void {
  const state = activeFonosterCalls.get(callId);
  if (!state) return;
  state.playbackEpoch += 1;
  state.holdMusicActive = false;
  state.isInterruptible = false;
  if (!state.transport.ended) {
    try {
      state.transport.clearAudio();
    } catch {
      // Ignore clear error on closing socket
    }
  }
}

export function stopFonosterHoldMusic(callId: string): boolean {
  const state = activeFonosterCalls.get(callId);
  if (!state || !state.holdMusicActive) return false;
  state.holdMusicActive = false;
  state.playbackEpoch += 1;
  state.isInterruptible = false;
  if (!state.transport.ended) {
    try {
      state.transport.clearAudio();
    } catch {
      // Ignore clear error on closing socket
    }
  }
  return true;
}

/**
 * Streams the built-in soft ambient smooth-jazz loop at gentle background volume.
 * Yields immediately (zero overlap) whenever any prompt, Talk Live mic, voicemail mute,
 * manual stop, or hangup increments `playbackEpoch`.
 */
export async function startFonosterHoldMusic(
  callId: string,
  options?: {
    breathPauseMs?: number;
    onStateChange?: (active: boolean) => void;
  }
): Promise<boolean> {
  const state = activeFonosterCalls.get(callId);
  if (!state || state.transport.ended || state.liveMicActive || state.holdMusicActive) {
    return false;
  }

  const entryEpoch = state.playbackEpoch;
  const breathPauseMs = options?.breathPauseMs ?? 320;
  if (breathPauseMs > 0) {
    await sleepMs(breathPauseMs);
  }

  if (
    state.transport.ended ||
    state.playbackEpoch !== entryEpoch ||
    state.liveMicActive ||
    state.holdMusicActive ||
    !activeFonosterCalls.has(callId)
  ) {
    return false;
  }

  const myEpoch = (state.playbackEpoch += 1);
  state.holdMusicActive = true;
  state.holdMusicEpoch = myEpoch;
  state.isStreamingAudio = true;
  state.isInterruptible = true;
  options?.onStateChange?.(true);

  const track = getHoldMusicTrack(state.transport.codec, state.transport.sampleRate);
  const frameMs = 20;
  const prebufferFrames = 2;
  let frameIdx = 0;
  let sentCount = 0;
  let lastFrameNs = process.hrtime.bigint();

  try {
    while (
      !state.transport.ended &&
      state.playbackEpoch === myEpoch &&
      state.holdMusicActive &&
      !state.liveMicActive &&
      activeFonosterCalls.has(callId)
    ) {
      const start = frameIdx * track.frameBytes;
      const rawFrame = track.audio.subarray(start, start + track.frameBytes);
      // Silky sine-eased fade-in over ~1.2s so the music glides in warmly after "Kindly hold..."
      const fadeProgress = sentCount < track.fadeInFrames ? sentCount / track.fadeInFrames : 1;
      const gain = fadeProgress < 1 ? Math.sin(fadeProgress * (Math.PI / 2)) : 1;
      const frame = gain < 0.995 ? scaleHoldMusicFrame(rawFrame, track.codec, gain) : rawFrame;

      state.hasSentAudio = true;
      try {
        state.transport.sendAudioFrame(frame);
      } catch {
        break;
      }

      frameIdx = (frameIdx + 1) % track.totalFrames;
      sentCount += 1;

      if (sentCount >= prebufferFrames) {
        if (sentCount === prebufferFrames) {
          lastFrameNs = process.hrtime.bigint();
          await sleepMs(frameMs);
          lastFrameNs += BigInt(frameMs) * 1_000_000n;
        } else {
          lastFrameNs = await paceNextFrameNs(lastFrameNs, frameMs);
        }
      }
    }
    return true;
  } finally {
    if (state.holdMusicEpoch === myEpoch) {
      state.holdMusicActive = false;
      state.holdMusicEpoch = undefined;
      options?.onStateChange?.(false);
    }
    if (state.playbackEpoch === myEpoch) {
      state.isStreamingAudio = false;
    }
  }
}

/**
 * Immediately silences any active or pending Fonoster voice prompts when voicemail is detected,
 * while keeping the live audio stream, Moonshine STT, DTMF listener, and dual-leg call recording active.
 */
export function muteFonosterForVoicemail(callId: string): void {
  const state = activeFonosterCalls.get(callId);
  if (!state) return;
  clearFonosterAmdTimers(state);
  state.amdResolved = true;
  state.greetStarted = false;
  state.liveMicActive = false;
  clearLiveMicPacer(state);
  stopFonosterPlayback(callId);
}

// Exact ITU-T G.711 u-law encoder for operator live microphone injection
const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

function linearToMuLaw(sample: number): number {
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

function clearLiveMicPacer(state: FonosterSessionState): void {
  if (state.liveMicPacerTimer) {
    clearTimeout(state.liveMicPacerTimer);
    state.liveMicPacerTimer = undefined;
  }
  state.liveMicQueue = undefined;
  state.liveMicRemainder = undefined;
  state.liveMicPcmRemainder = undefined;
  state.liveMicPrebuffered = false;
  state.liveMicInUnderrun = false;
  state.liveMicLastSample = 0;
  state.liveMicNextFrameNs = undefined;
  state.liveMicHp = undefined;
  state.liveMicLp1 = undefined;
  state.liveMicLp2 = undefined;
  state.liveMicFracPos = 0;
  state.liveMicPrevSample = 0;
}

function applyFrameFadeIn(
  frame: Buffer,
  codec: TelephonyCodec,
  sampleRate: number,
  fromSample: number,
  fadeMs = 4
): void {
  const sampleCount = codec === 'pcmu' ? frame.length : frame.length >> 1;
  const fadeSamples = Math.min(sampleCount, Math.max(8, Math.round((sampleRate * fadeMs) / 1000)));
  if (codec === 'pcmu') {
    for (let i = 0; i < fadeSamples; i++) {
      const t = (i + 1) / fadeSamples;
      const w = 0.5 - 0.5 * Math.cos(Math.PI * t);
      const cur = mulawToLinear(frame[i]);
      const blended = fromSample * (1 - w) + cur * w;
      frame[i] = linearToMuLaw(blended);
    }
  } else {
    for (let i = 0; i < fadeSamples; i++) {
      const t = (i + 1) / fadeSamples;
      const w = 0.5 - 0.5 * Math.cos(Math.PI * t);
      const cur = frame.readInt16LE(i * 2);
      const blended = Math.max(-32768, Math.min(32767, Math.round(fromSample * (1 - w) + cur * w)));
      frame.writeInt16LE(blended, i * 2);
    }
  }
}

function readFrameLastSample(frame: Buffer, codec: TelephonyCodec): number {
  if (!frame || frame.length < 1) return 0;
  if (codec === 'pcmu') {
    return mulawToLinear(frame[frame.length - 1]);
  }
  return frame.length >= 2 ? frame.readInt16LE(frame.length - 2) : 0;
}

function buildSilenceFadeFrame(
  frameBytes: number,
  codec: TelephonyCodec,
  fromSample: number
): Buffer {
  if (Math.abs(fromSample) < 16) {
    return Buffer.alloc(frameBytes, codec === 'pcmu' ? 0xff : 0x00);
  }
  const out = Buffer.alloc(frameBytes, codec === 'pcmu' ? 0xff : 0x00);
  const sampleCount = codec === 'pcmu' ? frameBytes : frameBytes >> 1;
  // Cosine fade to exact zero over the first half of the 20ms frame (10ms)
  const fadeLen = Math.max(8, sampleCount >> 1);
  for (let i = 0; i < fadeLen; i++) {
    const t = (i + 1) / fadeLen;
    const w = 0.5 + 0.5 * Math.cos(Math.PI * t);
    const val = fromSample * w;
    if (codec === 'pcmu') {
      out[i] = linearToMuLaw(val);
    } else {
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(val))), i * 2);
    }
  }
  return out;
}

/**
 * Enables or disables real-time 2-way operator microphone injection on a live call.
 * When enabled, stops any active automated TTS prompt and clears AMD timers so the operator's
 * real voice takes over seamlessly without talking over automated speech.
 */
export function setFonosterLiveMicActive(callId: string, active: boolean): boolean {
  const state = activeFonosterCalls.get(callId);
  if (!state || state.transport.ended) return false;
  state.liveMicActive = active;
  clearLiveMicPacer(state);
  if (active) {
    clearFonosterAmdTimers(state);
    state.amdResolved = true;
    state.greetStarted = true;
    stopFonosterPlayback(callId);
    // Stateful telephony conditioning filters persist across every mic packet (zero aliasing/rumble)
    state.liveMicHp = BiquadFilter.highPass(16000, 110);
    state.liveMicLp1 = BiquadFilter.lowPass(16000, 3200, 0.5411961);
    state.liveMicLp2 = BiquadFilter.lowPass(16000, 3200, 1.3065630);
    state.liveMicPrebuffered = false;
    state.liveMicInUnderrun = false;
    state.liveMicLastSample = 0;
    state.liveMicFracPos = 0;
    state.liveMicPrevSample = 0;
  }
  return true;
}

function scheduleLiveMicTick(callId: string, state: FonosterSessionState): void {
  if (state.transport.ended || !state.liveMicActive) {
    clearLiveMicPacer(state);
    return;
  }

  const codec = state.transport.codec;
  const targetRate = codec === 'pcmu' ? 8000 : state.transport.sampleRate || 8000;
  const bytesPerSample = codec === 'pcmu' ? 1 : 2;
  const frameBytes = Math.round((targetRate * 20) / 1000) * bytesPerSample;

  const nowNs = process.hrtime.bigint();
  if (!state.liveMicNextFrameNs) {
    state.liveMicNextFrameNs = nowNs;
  }

  const queue = state.liveMicQueue || [];
  let frameToSend: Buffer | null = null;

  if (!state.liveMicPrebuffered) {
    // Wait for a calm cushion (80ms initial, 40ms after underrun) so browser/proxy jitter never starves audio
    const requiredFrames = state.liveMicInUnderrun ? 2 : 4;
    if (queue.length >= requiredFrames) {
      state.liveMicPrebuffered = true;
      frameToSend = queue.shift()!;
      if (state.liveMicInUnderrun) {
        applyFrameFadeIn(frameToSend, codec, targetRate, state.liveMicLastSample || 0, 4);
        state.liveMicInUnderrun = false;
      } else {
        applyFrameFadeIn(frameToSend, codec, targetRate, 0, 3);
      }
    } else if (state.liveMicInUnderrun) {
      // Keep carrier RTP jitter buffer smoothly locked with comfort silence
      frameToSend = Buffer.alloc(frameBytes, codec === 'pcmu' ? 0xff : 0x00);
    }
  } else if (queue.length > 0) {
    frameToSend = queue.shift()!;
  } else {
    // Genuine underrun: smoothly fade last sample to zero and stay locked with comfort silence
    frameToSend = buildSilenceFadeFrame(frameBytes, codec, state.liveMicLastSample || 0);
    state.liveMicLastSample = 0;
    state.liveMicInUnderrun = true;
    state.liveMicPrebuffered = false;
  }

  if (frameToSend) {
    if (!state.liveMicInUnderrun) {
      state.liveMicLastSample = readFrameLastSample(frameToSend, codec);
    }
    try {
      state.hasSentAudio = true;
      state.transport.sendAudioFrame(frameToSend);
    } catch (err) {
      console.error(`[Fonoster Live Mic] Failed sending mic frame for ${callId}:`, err);
      clearLiveMicPacer(state);
      return;
    }
  }

  // Self-correcting monotonic 20.0ms schedule (re-anchors calmly on stalls > 40ms)
  state.liveMicNextFrameNs += FRAME_NS_20MS;
  const afterNs = process.hrtime.bigint();
  let delayMs = Number(state.liveMicNextFrameNs - afterNs) / 1_000_000;
  if (delayMs < -40) {
    state.liveMicNextFrameNs = afterNs;
    delayMs = 20;
  } else if (delayMs < 4) {
    delayMs = 4;
  }

  state.liveMicPacerTimer = setTimeout(() => {
    scheduleLiveMicTick(callId, state);
  }, delayMs);
}

/**
 * Encodes 16kHz mono PCM16 frames from the operator's browser microphone into the call's
 * negotiated telephony format (8kHz u-law or PCM16) using stateful 4th-order Butterworth
 * anti-alias filtering and drains exact 20ms monotonic frames with comfort silence on underrun.
 */
export function injectOperatorAudioFrame(callId: string, pcm16kBuffer: Buffer): boolean {
  const state = activeFonosterCalls.get(callId);
  if (!state || state.transport.ended || !state.liveMicActive || !pcm16kBuffer || pcm16kBuffer.length < 2) {
    return false;
  }

  const codec = state.transport.codec;
  const targetRate = codec === 'pcmu' ? 8000 : state.transport.sampleRate || 8000;

  // Carry leftover bytes/odd samples across packets so 16kHz->8kHz never drops a sample
  const rawCombined =
    state.liveMicPcmRemainder && state.liveMicPcmRemainder.length > 0
      ? Buffer.concat([state.liveMicPcmRemainder, pcm16kBuffer])
      : pcm16kBuffer;
  const needsPair = codec === 'pcmu' || targetRate === 8000;
  const alignedStep = needsPair ? 4 : 2;
  const alignedBytes = Math.floor(rawCombined.length / alignedStep) * alignedStep;
  state.liveMicPcmRemainder =
    alignedBytes < rawCombined.length ? Buffer.from(rawCombined.subarray(alignedBytes)) : undefined;
  if (alignedBytes <= 0) return true;

  const inPcm = rawCombined.subarray(0, alignedBytes);
  const inSampleCount = alignedBytes >> 1;

  // Apply continuous stateful bandpass conditioning (110Hz HPF + 4th-order 3.2kHz Butterworth LPF)
  // before downsampling to 8kHz so sibilants never alias into digital crackle on phone lines
  const hp = state.liveMicHp;
  const lp1 = state.liveMicLp1;
  const lp2 = state.liveMicLp2;
  const ceiling = codec === 'pcmu' ? 0.80 : 0.88;
  const knee = codec === 'pcmu' ? 0.60 : 0.72;
  const conditioned = new Float32Array(inSampleCount);
  for (let i = 0; i < inSampleCount; i++) {
    let s = inPcm.readInt16LE(i * 2) / 32768;
    if (needsPair) {
      if (hp) s = hp.process(s);
      if (lp1) s = lp1.process(s);
      if (lp2) s = lp2.process(s);
    }
    conditioned[i] = cleanSoftLimit(s, knee, ceiling);
  }

  let encoded: Buffer;
  if (codec === 'pcmu') {
    const outCount = inSampleCount >> 1;
    encoded = Buffer.allocUnsafe(outCount);
    for (let i = 0; i < outCount; i++) {
      const s = (conditioned[i * 2] + conditioned[i * 2 + 1]) * 0.5;
      const int16 = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      encoded[i] = linearToMuLaw(int16);
    }
  } else if (targetRate === 16000) {
    encoded = Buffer.allocUnsafe(inSampleCount * 2);
    for (let i = 0; i < inSampleCount; i++) {
      const int16 = conditioned[i] < 0 ? Math.round(conditioned[i] * 32768) : Math.round(conditioned[i] * 32767);
      encoded.writeInt16LE(Math.max(-32768, Math.min(32767, int16)), i * 2);
    }
  } else if (targetRate === 8000) {
    const outCount = inSampleCount >> 1;
    encoded = Buffer.allocUnsafe(outCount * 2);
    for (let i = 0; i < outCount; i++) {
      const s = (conditioned[i * 2] + conditioned[i * 2 + 1]) * 0.5;
      const int16 = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      encoded.writeInt16LE(Math.max(-32768, Math.min(32767, int16)), i * 2);
    }
  } else {
    // 16kHz -> 24kHz continuous boundary-carrying interpolation
    const ratio = 16000 / targetRate;
    const outArr: number[] = [];
    let pos = state.liveMicFracPos || 0;
    const prev = state.liveMicPrevSample || 0;
    while (pos < inSampleCount) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx === 0 ? prev : conditioned[idx - 1];
      const s1 = conditioned[idx];
      const interp = s0 + (s1 - s0) * frac;
      const int16 = interp < 0 ? Math.round(interp * 32768) : Math.round(interp * 32767);
      outArr.push(Math.max(-32768, Math.min(32767, int16)));
      pos += ratio;
    }
    state.liveMicFracPos = pos - inSampleCount;
    state.liveMicPrevSample = conditioned[inSampleCount - 1];
    encoded = Buffer.allocUnsafe(outArr.length * 2);
    for (let i = 0; i < outArr.length; i++) {
      encoded.writeInt16LE(outArr[i], i * 2);
    }
  }

  const bytesPerSample = codec === 'pcmu' ? 1 : 2;
  const frameBytes = Math.round((targetRate * 20) / 1000) * bytesPerSample;
  const combined =
    state.liveMicRemainder && state.liveMicRemainder.length > 0
      ? Buffer.concat([state.liveMicRemainder, encoded])
      : encoded;

  if (!state.liveMicQueue) {
    state.liveMicQueue = [];
  }
  let offset = 0;
  while (offset + frameBytes <= combined.length) {
    state.liveMicQueue.push(Buffer.from(combined.subarray(offset, offset + frameBytes)));
    offset += frameBytes;
  }
  state.liveMicRemainder =
    offset < combined.length ? Buffer.from(combined.subarray(offset)) : undefined;

  // Keep mic queue bounded (max 16 frames = 320ms); fade smoothly if trimming on extreme latency spike
  if (state.liveMicQueue.length > 16) {
    state.liveMicQueue.splice(0, state.liveMicQueue.length - 10);
    if (state.liveMicQueue.length > 0) {
      applyFrameFadeIn(state.liveMicQueue[0], codec, targetRate, state.liveMicLastSample || 0, 4);
    }
  }

  if (!state.liveMicPacerTimer) {
    state.liveMicNextFrameNs = process.hrtime.bigint();
    scheduleLiveMicTick(callId, state);
  }
  return true;
}

/**
 * Speaks custom text over a live Fonoster call by synthesizing neural speech locally in VoiceDrop
 * and streaming raw PCMU / PCM16 frames directly over the active WebSocket transport
 * (Twilio Media Streams JSON OR Fonoster Session v1 binary).
 * Completely bypasses Fonoster's Speech layer (Deepgram TTS/STT) and requires zero Vendor Keys!
 */
export async function sayOnFonosterCall(
  callId: string,
  text: string,
  options?: { interruptible?: boolean; preempt?: boolean; voice?: string }
): Promise<boolean> {
  const state = activeFonosterCalls.get(callId);
  const cleanText = String(text || '').trim();
  if (!state || state.transport.ended || !cleanText || state.liveMicActive) return false;

  const preempt = options?.preempt ?? true;
  const interruptible = options?.interruptible ?? true;

  if (preempt) {
    const shouldClear = state.holdMusicActive || state.isStreamingAudio;
    state.playbackEpoch += 1;
    state.holdMusicActive = false;
    state.isStreamingAudio = false;
    if (shouldClear && state.hasSentAudio) {
      try {
        state.transport.clearAudio();
      } catch {
        // Ignore clear error
      }
    }
  }
  const myEpoch = state.playbackEpoch;
  state.isInterruptible = interruptible;

  const negotiatedCodec: TelephonyCodec = state.transport.codec;
  const negotiatedRate: TelephonyRate = state.transport.sampleRate;

  try {
    const synthesized = await synthesizeTelephonyAudio(cleanText, {
      voice: options?.voice || state.voice,
      codec: negotiatedCodec,
      sampleRate: negotiatedRate,
    });

    if (state.transport.ended || state.playbackEpoch !== myEpoch) {
      return false;
    }

    const bytesPerSample = synthesized.codec === 'pcmu' ? 1 : 2;
    const frameMs = 20;
    const frameBytes = Math.round((synthesized.sampleRate * frameMs) / 1000) * bytesPerSample;
    const audioBuf = synthesized.audio;
    const totalFrames = Math.ceil(audioBuf.length / frameBytes);

    console.log(
      `[Fonoster Audio] Streaming TTS callId=${callId} proto=${state.transport.protocol} engine=${synthesized.engine} voice=${synthesized.voice} cached=${synthesized.cached} codec=${synthesized.codec}/${synthesized.sampleRate}Hz duration=${synthesized.durationMs}ms frames=${totalFrames}`
    );

    // Calm 2-frame (40ms) initial lead + monotonic hrtime 20ms pacing that NEVER bursts catch-up packets!
    const prebufferFrames = 2;
    let lastFrameNs = process.hrtime.bigint();
    state.isStreamingAudio = true;

    for (let i = 0; i < totalFrames; i++) {
      if (state.transport.ended || state.playbackEpoch !== myEpoch) {
        return false;
      }

      const start = i * frameBytes;
      const end = Math.min(start + frameBytes, audioBuf.length);
      let frame = audioBuf.subarray(start, end);
      if (frame.length < frameBytes) {
        const padded = Buffer.alloc(frameBytes, synthesized.codec === 'pcmu' ? 0xff : 0);
        frame.copy(padded);
        frame = padded;
      }

      const wasFirstAudio = !state.hasSentAudio;
      state.hasSentAudio = true;
      try {
        state.transport.sendAudioFrame(frame);
        if (wasFirstAudio) {
          console.log(
            `[Fonoster Audio] First outbound frame sent callId=${callId} proto=${state.transport.protocol} codec=${synthesized.codec} bytes=${frame.length}`
          );
        }
      } catch (sendErr) {
        console.error(`[Fonoster Audio] Failed sending outbound frame for ${callId}:`, sendErr);
        return false;
      }

      if (i + 1 >= prebufferFrames) {
        if (i + 1 === prebufferFrames) {
          lastFrameNs = process.hrtime.bigint();
          await sleepMs(frameMs);
          lastFrameNs += BigInt(frameMs) * 1_000_000n;
        } else {
          lastFrameNs = await paceNextFrameNs(lastFrameNs, frameMs);
        }
      }
    }

    if (state.transport.ended || state.playbackEpoch !== myEpoch) {
      return false;
    }

    // Wait for AppBridge playout confirmation via mark (with safe timeout fallback)
    const markName = `tts-${myEpoch}-${Date.now()}`;
    const playoutMarginMs = prebufferFrames * frameMs + 700;
    await Promise.race([
      state.transport.sendMark(markName).catch(() => ({ cleared: false })),
      sleepMs(playoutMarginMs),
    ]);

    if (state.playbackEpoch === myEpoch) {
      state.isInterruptible = false;
      state.isStreamingAudio = false;
    }
    return true;
  } catch (err) {
    console.error(`[Fonoster Audio] Raw TTS stream failed for ${callId}:`, err);
    return false;
  } finally {
    if (state.playbackEpoch === myEpoch) {
      state.isStreamingAudio = false;
    }
  }
}

export async function hangupFonosterCall(callId: string): Promise<boolean> {
  const state = activeFonosterCalls.get(callId);
  if (!state) return false;
  state.playbackEpoch += 1;
  clearFonosterAmdTimers(state);
  if (state.transport.ended) {
    activeFonosterCalls.delete(callId);
    return true;
  }
  try {
    await state.transport.hangup();
    activeFonosterCalls.delete(callId);
    return true;
  } catch (err) {
    console.error(`Fonoster hangup failed for ${callId}:`, err);
    activeFonosterCalls.delete(callId);
    return false;
  }
}

export interface FonosterVoiceBridgeHooks {
  resolveSession: (meta: { callId?: string; callRef: string; to: string }) => any | undefined;
  onSessionConnected: (session: any, callRef: string) => void;
  onAmdResult: (
    session: any,
    status: 'human' | 'voicemail' | 'fax' | 'unknown',
    rawLabel: string
  ) => Promise<void>;
  onStartHumanGreeting: (session: any, state: FonosterSessionState) => Promise<void>;
  onSpeechActivity?: (session: any, speaking: boolean) => void;
  onSpeechTurn: (
    session: any,
    text: string,
    confidence?: number,
    meta?: SpeechTranscriptMeta
  ) => Promise<boolean>;
  onDigitsSubmitted: (
    session: any,
    digits: string,
    submittedViaPound: boolean,
    state: FonosterSessionState
  ) => Promise<void>;
  onLocalRecordingReady?: (
    session: any,
    wavBuffer: Buffer,
    durationSec: number
  ) => Promise<void>;
  onMediaStalled?: (session: any) => void;
  onSessionError?: (session: any, err: { code?: string; message?: string; fatal?: boolean }) => void;
  onSessionEnded: (session: any, reason: string) => Promise<void>;
  getMaxDigits: (numDigits?: number) => number;
}

/**
 * Dual-protocol WebSocket server mounted on `/api/fonoster/stream`.
 * Automatically handles BOTH:
 *   1. Twilio Media Streams (`protocol: 'twilio'`) — zero Deepgram, Speech=None in Fonoster UI, 8kHz μ-law JSON
 *   2. Fonoster Session v1 (`protocol: 'fonoster'`) — backward-compatible binary PCM16/PCMU
 */
export function attachFonosterVoiceServer(
  httpServer: HttpServer,
  hooks: FonosterVoiceBridgeHooks
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  httpServer.on('upgrade', (req, socket, head) => {
    const pathname = (req.url || '').split('?')[0];
    if (pathname !== '/api/fonoster/stream') return;

    if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') {
      socket.setNoDelay(true);
    }

    console.log(
      '[Fonoster Voice] Incoming WebSocket upgrade request:',
      JSON.stringify({
        url: req.url,
        host: req.headers.host,
        forwardedHost: req.headers['x-forwarded-host'],
        forwardedProto: req.headers['x-forwarded-proto'],
        protocol: req.headers['sec-websocket-protocol'],
        remoteAddress: req.socket?.remoteAddress,
      })
    );

    wss.handleUpgrade(req, socket, head, (ws) => {
      handleDualProtocolSocket(ws, hooks);
    });
  });

  return wss;
}

// Precomputed ITU-T G.711 u-law -> Float32 lookup table for < 0.01ms pure-tone voicemail beep detection
const FONOSTER_MULAW_TO_FLOAT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const u = (~i) & 0xff;
  const sign = u & 0x80;
  const exp = (u >> 4) & 0x07;
  const mant = u & 0x0f;
  let sample = ((mant << 3) + 0x84) << exp;
  sample -= 0x84;
  FONOSTER_MULAW_TO_FLOAT[i] = (sign ? -sample : sample) / 32768;
}

/**
 * Ultra-fast 3-tap sinusoidal recurrence detector (< 0.01ms per 20ms frame).
 * Identifies pure narrowband single-frequency voicemail beeps (420–1700 Hz) while
 * rejecting broadband human speech and dual-tone DTMF keypad presses.
 */
export function detectSingleToneFrame(
  frame: Buffer,
  codec: TelephonyCodec,
  sampleRate: TelephonyRate
): { freqHz: number; rms: number } | null {
  const effectiveRate = codec === 'pcmu' ? 8000 : sampleRate || 8000;
  const count = codec === 'pcmu' ? frame.length : Math.floor(frame.length / 2);
  if (count < 40) return null;

  const samples = new Float32Array(count);
  let mean = 0;
  if (codec === 'pcmu') {
    for (let i = 0; i < count; i++) {
      const v = FONOSTER_MULAW_TO_FLOAT[frame[i]];
      samples[i] = v;
      mean += v;
    }
  } else {
    for (let i = 0; i < count; i++) {
      const v = frame.readInt16LE(i * 2) / 32768;
      samples[i] = v;
      mean += v;
    }
  }
  mean /= count;

  let totalSq = 0;
  for (let i = 0; i < count; i++) {
    const v = samples[i] - mean;
    samples[i] = v;
    totalSq += v * v;
  }
  const rms = Math.sqrt(totalSq / count);
  if (rms < 0.035) return null;

  // Exact single-tone recurrence: x[n-1] + x[n+1] = 2*cos(w)*x[n]
  let num = 0;
  let energy = 0;
  for (let i = 1; i < count - 1; i++) {
    const x = samples[i];
    num += (samples[i - 1] + samples[i + 1]) * x;
    energy += x * x;
  }
  if (energy < 1e-8) return null;

  const cosW = Math.max(-1, Math.min(1, num / (2 * energy)));
  const freqHz = (Math.acos(cosW) / (2 * Math.PI)) * effectiveRate;
  if (freqHz < 480 || freqHz > 1600) return null;

  let resSq = 0;
  const twoCosW = 2 * cosW;
  for (let i = 1; i < count - 1; i++) {
    const err = samples[i - 1] + samples[i + 1] - twoCosW * samples[i];
    resSq += err * err;
  }
  const resRatio = resSq / energy;
  // Pure single sinusoid (even 8-bit u-law quantized) has resRatio < 0.015; speech & DTMF are > 0.06
  if (resRatio > 0.02) return null;

  return { freqHz, rms };
}

function handleDualProtocolSocket(ws: WebSocket, hooks: FonosterVoiceBridgeHooks): void {
  let initialized = false;
  let activeState: FonosterSessionState | null = null;
  let activeSessionObj: any = null;
  let detectedProtocol: 'twilio' | 'fonoster' | null = null;
  let twilioStreamSid = '';
  let negotiatedCodec: TelephonyCodec = 'pcmu';
  let negotiatedRate: TelephonyRate = 8000;
  let connectedAt = Date.now();
  let voiceFramesSeen = 0;
  let silenceAfterVoiceFrames = 0;
  let pickupSpeechActive = false;
  let pickupHadSpeech = false;
  let pickupContinuousSpeechMs = 0;
  let pickupVoicedMs = 0;
  let pickupTrailingSilenceMs = 0;
  let toneLockCount = 0;
  let toneLockFreqHz = 0;
  let toneLockLastRms = 0;
  let beepDetected = false;
  let ended = false;
  let speechTracker: InboundSpeechTracker | null = null;
  let callRecorder: LiveCallRecorder | null = null;
  let monitorResampler: StreamingPcm16kResampler | null = null;
  let seenInboundMedia = false;
  let lastInboundMediaAt = 0;
  let mediaStallPingedAt = 0;

  const markWaiters = new Map<string, Array<(res: { cleared: boolean }) => void>>();

  const resolveMark = (name: string, cleared = false) => {
    const list = markWaiters.get(name);
    const fn = list?.shift();
    if (list && list.length === 0) markWaiters.delete(name);
    fn?.({ cleared });
  };

  const clearAllMarks = () => {
    for (const list of markWaiters.values()) {
      for (const fn of list) fn({ cleared: true });
    }
    markWaiters.clear();
  };

  const sendJson = (payload: Record<string, any>) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload), { compress: false });
    }
  };

  // Fast keepalive + inbound media stall detector so recipient hangup is detected in < 1s
  // even when a reverse proxy (Traefik/Nginx) delays WebSocket TCP FIN!
  let isAlive = true;
  ws.on('pong', () => {
    isAlive = true;
    mediaStallPingedAt = 0;
  });
  const pingTimer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!isAlive) {
      ws.terminate();
      return;
    }
    isAlive = false;
    try {
      ws.ping();
    } catch {}
  }, 10000);

  const mediaWatchTimer = setInterval(() => {
    if (ended || !initialized || !activeSessionObj || !seenInboundMedia) return;
    if (ws.readyState !== WebSocket.OPEN) {
      finishSession('socket_not_open');
      return;
    }
    const silentMs = Date.now() - lastInboundMediaAt;
    if (silentMs >= 1050) {
      // Inbound 20ms RTP packets stopped arriving — likely recipient hung up!
      // Trigger immediate CDR check + fast WebSocket ping probe.
      hooks.onMediaStalled?.(activeSessionObj);
      if (!mediaStallPingedAt) {
        mediaStallPingedAt = Date.now();
        try {
          ws.ping();
        } catch {
          finishSession('media_stall_ping_error');
        }
      } else if (Date.now() - mediaStallPingedAt >= 900 && silentMs >= 2000) {
        console.warn(
          `[Fonoster Voice] Inbound media stalled for ${silentMs}ms with no pong — closing callId=${activeSessionObj.id}`
        );
        try {
          ws.terminate();
        } catch {}
        finishSession('inbound_media_ended');
      }
    } else {
      mediaStallPingedAt = 0;
    }
  }, 350);

  // Guard against silent connections that never send start/session.start
  const startTimeout = setTimeout(() => {
    if (!initialized && ws.readyState === WebSocket.OPEN) {
      console.warn('[Fonoster Voice] Closing idle WebSocket: no start / session.start within 8s');
      ws.close(1008, 'no start message');
    }
  }, 8000);

  const transport: FonosterStreamTransport = {
    get protocol() {
      return detectedProtocol || 'twilio';
    },
    get codec() {
      return negotiatedCodec;
    },
    get sampleRate() {
      return negotiatedRate;
    },
    get ended() {
      return ended || ws.readyState !== WebSocket.OPEN;
    },
    sendAudioFrame: (frame: Buffer) => {
      if (ended || ws.readyState !== WebSocket.OPEN) return;
      callRecorder?.recordOutbound(frame, negotiatedCodec, negotiatedRate);
      if (detectedProtocol === 'twilio') {
        const payloadObj: Record<string, any> = {
          event: 'media',
          media: {
            payload: frame.toString('base64'),
          },
        };
        if (twilioStreamSid) {
          payloadObj.streamSid = twilioStreamSid;
        }
        sendJson(payloadObj);
      } else {
        ws.send(frame, { binary: true, compress: false });
      }
    },
    clearAudio: () => {
      if (ended || ws.readyState !== WebSocket.OPEN) return;
      if (detectedProtocol === 'twilio') {
        sendJson({ event: 'clear', streamSid: twilioStreamSid });
      } else {
        sendJson({ type: 'clear' });
      }
    },
    sendMark: (name: string) =>
      new Promise((resolve) => {
        if (ended || ws.readyState !== WebSocket.OPEN) {
          resolve({ cleared: true });
          return;
        }
        const list = markWaiters.get(name) || [];
        list.push(resolve);
        markWaiters.set(name, list);
        if (detectedProtocol === 'twilio') {
          sendJson({
            event: 'mark',
            streamSid: twilioStreamSid,
            mark: { name },
          });
        } else {
          sendJson({ type: 'mark', name });
        }
      }),
    hangup: async () => {
      if (ended) return;
      if (ws.readyState === WebSocket.OPEN) {
        if (detectedProtocol === 'fonoster') {
          sendJson({ type: 'hangup' });
        }
        try {
          ws.close(1000, 'hangup');
        } catch {}
      }
    },
  };

  const triggerVoicemailDetected = async (rawLabel: string) => {
    if (!activeState || !activeSessionObj || ended) return;
    if (activeSessionObj.humanPickedUpAfterVoicemail || activeState.dtmfSeen) return;
    if (activeSessionObj.answeredBy === 'voicemail') return;

    console.log(
      `[Fonoster AMD] Instant voicemail detected callId=${activeSessionObj.id} reason=${rawLabel}`
    );
    clearFonosterAmdTimers(activeState);
    activeState.amdResolved = true;
    activeState.greetStarted = false;
    activeSessionObj.promptsStarted = false;
    stopFonosterPlayback(activeSessionObj.id);
    await hooks.onAmdResult(activeSessionObj, 'voicemail', rawLabel);
  };

  const triggerGreetingOnce = async (sourceLabel = 'raw_audio_pickup') => {
    if (!activeState || !activeSessionObj || activeState.greetStarted || ended) return;
    if (activeSessionObj.answeredBy === 'voicemail' && !activeSessionObj.humanPickedUpAfterVoicemail) {
      return;
    }
    activeState.greetStarted = true;
    clearFonosterAmdTimers(activeState);
    if (!activeState.amdResolved) {
      activeState.amdResolved = true;
      await hooks.onAmdResult(activeSessionObj, 'human', sourceLabel);
    }
    if (activeSessionObj.answeredBy === 'voicemail' && !activeSessionObj.humanPickedUpAfterVoicemail) {
      activeState.greetStarted = false;
      return;
    }
    await hooks.onStartHumanGreeting(activeSessionObj, activeState);
  };

  const handleInboundAudioFrame = (frame: Buffer) => {
    if (!activeState || ended) return;
    seenInboundMedia = true;
    lastInboundMediaAt = Date.now();
    mediaStallPingedAt = 0;

    // Record recipient's live inbound audio into our synchronized two-way HD call recording
    callRecorder?.recordInbound(frame, negotiatedCodec, negotiatedRate);

    // Continuously feed every inbound recipient audio frame into live streaming STT (before, during, and after prompts!)
    speechTracker?.pushFrame(frame);

    // Stream smooth click-free 16kHz PCM16 recipient audio to any connected operator listening live
    if (activeSessionObj && hasMonitorSubscribers(activeSessionObj.id)) {
      if (!monitorResampler) {
        monitorResampler = new StreamingPcm16kResampler(negotiatedCodec, negotiatedRate);
      }
      const float16k = monitorResampler.push(frame);
      if (float16k.length > 0) {
        const pcm16Out = Buffer.allocUnsafe(float16k.length * 2);
        for (let i = 0; i < float16k.length; i++) {
          // Keep normal caller speech completely linear; gently soft-limit only loud peaks
          const s = cleanSoftLimit(float16k[i] * 1.15, 0.68, 0.90);
          pcm16Out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), i * 2);
        }
        broadcastMonitorAudio(activeSessionObj.id, pcm16Out, 1.0);
      }
    } else {
      monitorResampler = null;
    }

    const effectiveRate = negotiatedCodec === 'pcmu' ? 8000 : negotiatedRate || 8000;
    const frameSampleCount = negotiatedCodec === 'pcmu' ? frame.length : Math.floor(frame.length / 2);
    const frameMs = frameSampleCount > 0 ? (frameSampleCount / effectiveRate) * 1000 : 20;

    const elapsed = Date.now() - connectedAt;
    // Skip initial SIP pickup click/pop frames
    if (elapsed < 250) return;

    // Layer 2A: Real-time single-frequency voicemail beep detector (480–1600 Hz sustained >= 300ms)
    if (
      !beepDetected &&
      activeSessionObj &&
      !activeSessionObj.humanPickedUpAfterVoicemail &&
      !activeState.dtmfSeen &&
      activeSessionObj.answeredBy !== 'voicemail'
    ) {
      const tone = detectSingleToneFrame(frame, negotiatedCodec, negotiatedRate);
      if (tone) {
        if (
          toneLockCount === 0 ||
          (Math.abs(tone.freqHz - toneLockFreqHz) <= 25 &&
            Math.abs(tone.rms - toneLockLastRms) <= Math.max(0.025, toneLockLastRms * 0.25))
        ) {
          toneLockCount += 1;
          toneLockFreqHz =
            toneLockCount === 1 ? tone.freqHz : toneLockFreqHz * 0.8 + tone.freqHz * 0.2;
          toneLockLastRms = tone.rms;
          if (toneLockCount >= 15) {
            beepDetected = true;
            activeSessionObj.voicemailGreetingComplete = true;
            const hz = Math.round(toneLockFreqHz);
            void triggerVoicemailDetected(`fonoster_voicemail_beep_${hz}hz`);
            return;
          }
        } else {
          toneLockCount = 1;
          toneLockFreqHz = tone.freqHz;
          toneLockLastRms = tone.rms;
        }
      } else {
        toneLockCount = 0;
      }
    }

    // Layer 2B: Pre-greeting cadence AMD ONLY (never runs after prompts start so speakerphone echo,
    // background noise, or a real human talking mid-call can NEVER falsely mute the call!)
    if (
      activeState.greetStarted ||
      elapsed > 6500 ||
      activeSessionObj?.answeredBy === 'voicemail' ||
      activeSessionObj?.humanPickedUpAfterVoicemail ||
      activeState.dtmfSeen
    ) {
      return;
    }

    const rms = computeFrameRms(frame, negotiatedCodec);
    const isVoice = rms >= 0.028;
    const monologueThresholdMs = 2600;
    const voicedThresholdMs = 1800;

    if (isVoice) {
      voiceFramesSeen += 1;
      silenceAfterVoiceFrames = 0;
      pickupTrailingSilenceMs = 0;

      if (!pickupSpeechActive && voiceFramesSeen >= 3) {
        pickupSpeechActive = true;
        pickupHadSpeech = true;
        pickupContinuousSpeechMs = voiceFramesSeen * frameMs;
        pickupVoicedMs = voiceFramesSeen * frameMs;
        if (activeState.pickupConfirmTimer) {
          clearTimeout(activeState.pickupConfirmTimer);
          activeState.pickupConfirmTimer = undefined;
        }
      } else if (pickupSpeechActive) {
        pickupContinuousSpeechMs += frameMs;
        pickupVoicedMs += frameMs;
      }

      if (
        pickupSpeechActive &&
        pickupContinuousSpeechMs >= monologueThresholdMs &&
        pickupVoicedMs >= voicedThresholdMs
      ) {
        pickupSpeechActive = false;
        void triggerVoicemailDetected('fonoster_cadence_machine_start');
      }
    } else if (pickupSpeechActive) {
      silenceAfterVoiceFrames += 1;
      pickupTrailingSilenceMs += frameMs;
      // Brief intra-word breath gaps (< 280ms) stay inside the opening monologue window
      if (pickupTrailingSilenceMs < 280) {
        pickupContinuousSpeechMs += frameMs;
        if (
          pickupContinuousSpeechMs >= monologueThresholdMs &&
          pickupVoicedMs >= voicedThresholdMs
        ) {
          pickupSpeechActive = false;
          void triggerVoicemailDetected('fonoster_cadence_machine_start');
          return;
        }
      } else {
        const burstMs = pickupContinuousSpeechMs;
        pickupSpeechActive = false;
        voiceFramesSeen = 0;
        silenceAfterVoiceFrames = 0;
        pickupTrailingSilenceMs = 0;
        pickupContinuousSpeechMs = 0;
        pickupVoicedMs = 0;

        if (!activeState.greetStarted) {
          const confirmDelayMs = burstMs < 1050 ? 180 : 300;
          if (activeState.pickupConfirmTimer) clearTimeout(activeState.pickupConfirmTimer);
          const stateRef = activeState;
          stateRef.pickupConfirmTimer = setTimeout(() => {
            stateRef.pickupConfirmTimer = undefined;
            if (!ended && !stateRef.greetStarted && activeSessionObj?.answeredBy !== 'voicemail') {
              void triggerGreetingOnce('local_vad_human_pickup');
            }
          }, confirmDelayMs);
        }
      }
    } else {
      voiceFramesSeen = 0;
    }
  };

  const handleDtmfDigit = (rawDigit: string) => {
    if (!activeState || !activeSessionObj || ended) return;
    const key = String(rawDigit || '').trim();
    if (!key) return;

    activeState.dtmfSeen = true;
    clearFonosterAmdTimers(activeState);
    console.log(`[Fonoster DTMF] callId=${activeSessionObj.id} proto=${detectedProtocol} digit=${key}`);

    if (activeState.isInterruptible) {
      stopFonosterPlayback(activeSessionObj.id);
    }

    if (activeSessionObj.answeredBy === 'voicemail' && !activeSessionObj.humanPickedUpAfterVoicemail) {
      activeSessionObj.humanPickedUpAfterVoicemail = true;
      void hooks
        .onAmdResult(activeSessionObj, 'human', 'dtmf_human_pickup')
        .then(() => triggerGreetingOnce('dtmf_human_pickup'));
    } else if (!activeState.greetStarted) {
      activeState.amdResolved = true;
      void hooks.onAmdResult(activeSessionObj, 'human', 'dtmf_confirmed_human');
    }

    if (key === '#') {
      if (activeState.digitBuffer.length >= 1) {
        const submitted = activeState.digitBuffer;
        activeState.digitBuffer = '';
        void hooks.onDigitsSubmitted(activeSessionObj, submitted, true, activeState);
      }
      return;
    }

    if (/^[0-9*]$/.test(key)) {
      activeState.digitBuffer += key;
      const maxDigits = hooks.getMaxDigits(activeSessionObj.numDigits);
      if (activeState.digitBuffer.length >= maxDigits) {
        const submitted = activeState.digitBuffer.slice(0, maxDigits);
        activeState.digitBuffer = '';
        void hooks.onDigitsSubmitted(activeSessionObj, submitted, false, activeState);
      }
    }
  };

  const startVoiceSession = (meta: {
    protocol: 'twilio' | 'fonoster';
    callId?: string;
    callRef: string;
    from: string;
    to: string;
    codec: TelephonyCodec;
    sampleRate: TelephonyRate;
    streamSid?: string;
  }) => {
    if (initialized) return;
    initialized = true;
    clearTimeout(startTimeout);

    detectedProtocol = meta.protocol;
    twilioStreamSid = meta.streamSid || '';
    negotiatedCodec = meta.codec;
    negotiatedRate = meta.sampleRate;
    connectedAt = Date.now();

    const session = hooks.resolveSession({
      callId: meta.callId,
      callRef: meta.callRef,
      to: meta.to,
    });

    if (!session) {
      console.warn(
        `[Fonoster Voice] Incoming ${meta.protocol} stream for unknown callId=${meta.callId || ''} callRef=${meta.callRef} to=${meta.to}`
      );
      void transport.hangup();
      return;
    }

    activeSessionObj = session;
    console.log(
      `[Fonoster Voice] Stream session connected (protocol=${meta.protocol}, Deepgram bypassed):`,
      JSON.stringify({
        callId: session.id,
        callRef: meta.callRef,
        streamSid: twilioStreamSid || undefined,
        from: meta.from,
        to: meta.to,
        codec: negotiatedCodec,
        sampleRate: negotiatedRate,
      })
    );

    const state: FonosterSessionState = {
      transport,
      callId: session.id,
      voice: session.voice,
      digitBuffer: '',
      greetStarted: Boolean(session.promptsStarted),
      amdResolved: false,
      playbackEpoch: 0,
      isInterruptible: false,
      hasSentAudio: false,
    };

    activeState = state;
    activeFonosterCalls.set(session.id, state);

    // Start real-time dual-leg call audio recorder (records BOTH VoiceDrop prompts & recipient voice smoothly!)
    if (session.recordCall !== false) {
      callRecorder = new LiveCallRecorder(session.id);
    }

    // Attach real-time zero-key built-in local Moonshine Tiny streaming STT tracker (~80ms latency!).
    // Emits instant 40ms speaking indicator + word-by-word partials without interrupting active voice prompts!
    speechTracker = new InboundSpeechTracker({
      callId: session.id,
      codec: negotiatedCodec,
      sampleRate: negotiatedRate,
      onSpeechActivity: (speaking) => {
        if (!activeSessionObj || ended) return;
        hooks.onSpeechActivity?.(activeSessionObj, speaking);
      },
      onTranscript: async (text, confidence, _engine, meta) => {
        if (!activeSessionObj) return;
        const shouldWake = await hooks.onSpeechTurn(activeSessionObj, text, confidence, meta);
        if (shouldWake) {
          await triggerGreetingOnce('speech_human_pickup');
        }
      },
    });

    hooks.onSessionConnected(session, meta.callRef);

    // Smart quiet-pickup gate: start greeting at 1.1s if the line stayed quiet (fast for live humans,
    // still gives instant voicemail openers time to start talking)
    state.amdFallbackTimer = setTimeout(() => {
      state.amdFallbackTimer = undefined;
      if (
        !state.greetStarted &&
        !ended &&
        activeSessionObj?.answeredBy !== 'voicemail' &&
        !pickupSpeechActive &&
        !pickupHadSpeech
      ) {
        void triggerGreetingOnce('immediate_pickup_cadence');
      }
    }, 1100);

    // Safety ceiling: if noisy line never resolved voicemail/human within 4.0s, proceed smoothly
    state.amdMaxWaitTimer = setTimeout(() => {
      state.amdMaxWaitTimer = undefined;
      if (!state.greetStarted && !ended && activeSessionObj?.answeredBy !== 'voicemail') {
        void triggerGreetingOnce('immediate_pickup_cadence');
      }
    }, 4000);
  };

  const finishSession = (reason: string) => {
    if (ended) return;
    ended = true;
    clearTimeout(startTimeout);
    clearInterval(pingTimer);
    clearInterval(mediaWatchTimer);
    clearAllMarks();
    speechTracker?.flushAndClose();
    const recorded = callRecorder?.finalize() || null;

    if (activeState) {
      activeState.liveMicActive = false;
      clearLiveMicPacer(activeState);
      activeState.holdMusicActive = false;
      activeState.holdMusicEpoch = undefined;
      activeState.playbackEpoch += 1;
      clearFonosterAmdTimers(activeState);
      activeFonosterCalls.delete(activeState.callId);
      closeMonitorSubscribers(activeState.callId);
    }
    monitorResampler = null;

    if (activeSessionObj) {
      const finishedSession = activeSessionObj;
      console.log(
        `[Fonoster Voice] Session ended callId=${finishedSession.id} proto=${detectedProtocol} reason=${reason} recorded=${Boolean(recorded)}`
      );
      // 1. Start background HD MP3 transcode (synchronously marks inFlightLocalRecordings, yields immediately to ffmpeg)
      if (recorded && hooks.onLocalRecordingReady) {
        void hooks
          .onLocalRecordingReady(finishedSession, recorded.wavBuffer, recorded.durationSec)
          .catch((recErr) => {
            console.error(
              `[Fonoster Recorder] Failed to save recording for ${finishedSession.id}:`,
              recErr
            );
          });
      }

      // 2. IMMEDIATELY mark the call ended on the dashboard (< 5ms!) — NEVER waits for ffmpeg transcoding!
      void hooks.onSessionEnded(finishedSession, reason);
    }
  };

  ws.on('message', (raw, isBinary) => {
    if (isBinary) {
      // Fonoster Session v1 binary audio frame: first byte is trackId, rest is PCM16/PCMU payload
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      if (buf.length > 1) {
        handleInboundAudioFrame(buf.subarray(1));
      }
      return;
    }

    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    // --- 1. Twilio Media Streams protocol (`protocol: 'twilio'`) ---
    if (typeof msg.event === 'string') {
      if (msg.event === 'connected') {
        detectedProtocol = 'twilio';
        return;
      }
      if (msg.event === 'start') {
        console.log('[Fonoster Voice] Raw Twilio start message:', JSON.stringify(msg));
        const s = msg.start || {};
        const custom = s.customParameters || msg.customParameters || {};
        const streamSid = String(msg.streamSid || s.streamSid || '');
        const callRef = String(s.callSid || msg.callSid || custom.callRef || '');
        const callId = typeof custom.callId === 'string' ? custom.callId : undefined;
        const from = String(custom.from || s.from || '');
        const to = String(custom.to || s.to || '');
        const encoding = String(s.mediaFormat?.encoding || '').toLowerCase();
        // IMPORTANT: "audio/pcmu" contains "pcm" — only select pcm16 for explicit linear PCM!
        // Twilio Media Streams defaults to 8kHz G.711 mu-law (pcmu).
        const isLinearPcm =
          encoding.includes('pcm16') ||
          encoding.includes('l16') ||
          encoding.includes('linear') ||
          encoding.includes('slin');
        const codec: TelephonyCodec = isLinearPcm ? 'pcm16' : 'pcmu';
        const rawRate = Number(s.mediaFormat?.sampleRate || 8000);
        const sampleRate: TelephonyRate =
          codec === 'pcmu' ? 8000 : rawRate === 16000 || rawRate === 24000 ? (rawRate as TelephonyRate) : 8000;

        startVoiceSession({
          protocol: 'twilio',
          callId,
          callRef,
          from,
          to,
          codec,
          sampleRate,
          streamSid,
        });
        return;
      }
      if (msg.event === 'media') {
        if (!twilioStreamSid && msg.streamSid) {
          twilioStreamSid = String(msg.streamSid);
        }
        const track = String(msg.media?.track || 'inbound').toLowerCase();
        if (track === 'outbound' || track === 'outbound_track') return;
        const b64 = msg.media?.payload;
        if (typeof b64 === 'string' && b64.length > 0) {
          handleInboundAudioFrame(Buffer.from(b64, 'base64'));
        }
        return;
      }
      if (msg.event === 'dtmf') {
        handleDtmfDigit(msg.dtmf?.digit ?? msg.digit ?? '');
        return;
      }
      if (msg.event === 'mark') {
        const name = String(msg.mark?.name || msg.name || '');
        if (name) resolveMark(name, false);
        return;
      }
      if (msg.event === 'stop') {
        finishSession('twilio_stream_stop');
        return;
      }
      return;
    }

    // --- 2. Fonoster Session v1 protocol (`protocol: 'fonoster'`) ---
    if (typeof msg.type === 'string') {
      if (msg.type === 'session.start') {
        const codec: TelephonyCodec = msg.audio?.codec === 'pcmu' ? 'pcmu' : 'pcm16';
        const rawRate = Number(msg.audio?.rate || 16000);
        const sampleRate: TelephonyRate =
          codec === 'pcmu' ? 8000 : rawRate === 8000 || rawRate === 24000 ? (rawRate as TelephonyRate) : 16000;
        const metaCallId = typeof msg.metadata?.callId === 'string' ? msg.metadata.callId : undefined;
        startVoiceSession({
          protocol: 'fonoster',
          callId: metaCallId,
          callRef: String(msg.callRef || ''),
          from: String(msg.from || ''),
          to: String(msg.to || ''),
          codec,
          sampleRate,
        });
        return;
      }
      if (msg.type === 'dtmf') {
        handleDtmfDigit(msg.digit ?? '');
        return;
      }
      if (msg.type === 'mark') {
        if (msg.name) resolveMark(String(msg.name), msg.cleared === true);
        return;
      }
      if (msg.type === 'amd.result' && activeSessionObj && activeState && !activeState.greetStarted) {
        activeState.amdResolved = true;
        clearFonosterAmdTimers(activeState);
        const rawStatus = String(msg.status || 'unknown').toLowerCase();
        const mapped: 'human' | 'voicemail' | 'fax' | 'unknown' =
          rawStatus === 'human'
            ? 'human'
            : rawStatus === 'voicemail' || rawStatus === 'machine' || rawStatus === 'ivr'
            ? 'voicemail'
            : 'unknown';
        const rawLabel = `fonoster_${rawStatus}${msg.reason ? `_${msg.reason}` : ''}`;
        void hooks.onAmdResult(activeSessionObj, mapped, rawLabel).then(async () => {
          if (mapped === 'human' || (mapped === 'unknown' && activeSessionObj.answeredBy !== 'voicemail')) {
            await triggerGreetingOnce(rawLabel);
          }
        });
        return;
      }
      if (msg.type === 'turn.ended' && activeSessionObj) {
        const text = String(msg.text || '').trim();
        if (text) {
          void hooks.onSpeechTurn(activeSessionObj, text, msg.confidence).then(async (shouldWake) => {
            if (shouldWake) await triggerGreetingOnce('speech_human_pickup');
          });
        }
        return;
      }
      if (msg.type === 'error' && activeSessionObj) {
        console.error(`[Fonoster Voice] Session error (${activeSessionObj.id}):`, msg);
        hooks.onSessionError?.(activeSessionObj, {
          code: msg.code,
          message: msg.message,
          fatal: msg.fatal === true,
        });
        if (msg.fatal === true) {
          finishSession('error');
        }
        return;
      }
      if (msg.type === 'session.end') {
        finishSession(String(msg.reason || 'ended'));
        return;
      }
    }
  });

  ws.on('close', (code, reasonBuf) => {
    const reasonText = reasonBuf?.toString()?.trim();
    finishSession(reasonText ? `closed_${code}_${reasonText}` : `closed_${code}`);
  });

  ws.on('error', (err) => {
    console.error('[Fonoster Voice] WebSocket error:', err);
    finishSession('socket_error');
  });
}
