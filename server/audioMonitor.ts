import type { Server as HttpServer, IncomingMessage } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { PCM16_SAMPLE_RATE } from './tts.ts';

const MONITOR_PATH = '/api/call/audio-monitor';
const subscribersByCall = new Map<string, Set<WebSocket>>();
const micOwnerByCall = new Map<string, WebSocket>();

export interface AudioMonitorServerOptions {
  authorize: (callId: string, deviceId: string) => boolean;
  onOperatorAudio?: (callId: string, pcm16kBuffer: Buffer) => void;
  onMicStateChange?: (callId: string, active: boolean) => void;
}

export function attachAudioMonitorServer(
  httpServer: HttpServer,
  authorizeOrOptions: ((callId: string, deviceId: string) => boolean) | AudioMonitorServerOptions
): WebSocketServer {
  const opts: AudioMonitorServerOptions =
    typeof authorizeOrOptions === 'function'
      ? { authorize: authorizeOrOptions }
      : authorizeOrOptions;

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  httpServer.on('upgrade', (req: IncomingMessage, socket, head) => {
    const rawUrl = req.url || '';
    const pathname = rawUrl.split('?')[0];
    if (pathname !== MONITOR_PATH) return;

    try {
      const parsed = new URL(rawUrl, 'http://localhost');
      const callId = (parsed.searchParams.get('callId') || '').trim();
      const deviceId = (parsed.searchParams.get('deviceId') || '').trim();

      if (!callId || !deviceId || !opts.authorize(callId, deviceId)) {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }

      if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') {
        socket.setNoDelay(true);
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        let set = subscribersByCall.get(callId);
        if (!set) {
          set = new Set();
          subscribersByCall.set(callId, set);
        }
        set.add(ws);

        // Notify browser player of exact PCM16 stream parameters
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'audio.format',
              codec: 'pcm16',
              sampleRate: PCM16_SAMPLE_RATE,
              channels: 1,
              callId,
            })
          );
        }

        ws.on('message', (data, isBinary) => {
          if (isBinary) {
            // Only the authorized active mic owner may inject microphone audio into the call
            if (micOwnerByCall.get(callId) !== ws) return;
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
            if (buf.length >= 2 && buf.length <= 65536) {
              opts.onOperatorAudio?.(callId, buf);
            }
            return;
          }

          let msg: any;
          try {
            msg = JSON.parse(data.toString());
          } catch {
            return;
          }

          if (msg?.type === 'mic.state') {
            const wantActive = msg.active === true;
            if (wantActive) {
              const prevOwner = micOwnerByCall.get(callId);
              if (prevOwner && prevOwner !== ws && prevOwner.readyState === WebSocket.OPEN) {
                try {
                  prevOwner.send(JSON.stringify({ type: 'mic.ack', active: false, reason: 'taken_over' }));
                } catch {}
              }
              micOwnerByCall.set(callId, ws);
              opts.onMicStateChange?.(callId, true);
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'mic.ack', active: true }));
              }
            } else if (micOwnerByCall.get(callId) === ws) {
              micOwnerByCall.delete(callId);
              opts.onMicStateChange?.(callId, false);
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'mic.ack', active: false }));
              }
            }
          }
        });

        const cleanup = () => {
          if (micOwnerByCall.get(callId) === ws) {
            micOwnerByCall.delete(callId);
            opts.onMicStateChange?.(callId, false);
          }
          const group = subscribersByCall.get(callId);
          if (group) {
            group.delete(ws);
            if (group.size === 0) subscribersByCall.delete(callId);
          }
        };

        ws.on('close', cleanup);
        ws.on('error', cleanup);
      });
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    }
  });

  return wss;
}

export function hasMonitorSubscribers(callId: string): boolean {
  const group = subscribersByCall.get(callId);
  return Boolean(group && group.size > 0);
}

/**
 * Broadcasts a live PCM16 16kHz mono audio frame to all connected operator browsers monitoring this call.
 */
export function broadcastMonitorAudio(callId: string, pcm16Frame: Buffer, gain = 1.0): void {
  const group = subscribersByCall.get(callId);
  if (!group || group.size === 0 || !pcm16Frame || pcm16Frame.length === 0) return;

  let payload = pcm16Frame;
  if (gain !== 1.0) {
    payload = Buffer.allocUnsafe(pcm16Frame.length);
    const samples = pcm16Frame.length >> 1;
    for (let i = 0; i < samples; i++) {
      const scaled = Math.round(pcm16Frame.readInt16LE(i * 2) * gain);
      payload.writeInt16LE(Math.max(-32768, Math.min(32767, scaled)), i * 2);
    }
  }

  for (const ws of group) {
    // Drop frames if client socket has >6.4KB (~200ms) queued so live audio never drifts behind real time
    if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 6400) {
      ws.send(payload, { binary: true, compress: false });
    }
  }
}

export function closeMonitorSubscribers(callId: string): void {
  micOwnerByCall.delete(callId);
  const group = subscribersByCall.get(callId);
  if (!group) return;
  for (const ws of group) {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'audio.end', callId }));
        ws.close(1000);
      }
    } catch {}
  }
  subscribersByCall.delete(callId);
}
