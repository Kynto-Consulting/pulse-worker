import { DurableObject } from 'cloudflare:workers';
import { Env } from './index';
import { loadConfig, PulseConfig } from './config';
import { SUBPROTOCOL, TokenBucket, decodeHeaderJson } from './security';
import { PresenceMember, PulseFeatureFlags, PulseMetadata, PulseScope, SessionData } from './types';

// WebSocket close codes used by this worker.
export const CLOSE_POLICY_VIOLATION = 1008; // rate limit exceeded
export const CLOSE_MESSAGE_TOO_BIG = 1009;
export const CLOSE_INTERNAL_ERROR = 1011;

export class PulseBroker extends DurableObject {
  env: Env;
  sessions: Map<WebSocket, SessionData>;
  private buckets: Map<WebSocket, TokenBucket> = new Map();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.env = env;
    this.sessions = new Map();

    for (const socket of this.ctx.getWebSockets()) {
      const session = socket.deserializeAttachment() as SessionData | null;
      if (session) {
        this.sessions.set(socket, session);
      }
    }
  }

  private getConfig(): PulseConfig | null {
    const loaded = loadConfig(this.env);
    return loaded.ok ? loaded.config : null;
  }

  /** Send to every socket that holds the `read` scope (except the sender unless includeSender). */
  private fanOut(message: string | ArrayBuffer, sender: WebSocket | null = null, includeSender = false) {
    for (const ws of this.ctx.getWebSockets()) {
      if (sender && !includeSender && ws === sender) continue;
      const session = this.sessions.get(ws);
      if (!session || !session.scopes.includes('read')) continue;
      try {
        ws.send(message);
      } catch {
        // ignore disconnected clients
      }
    }
  }

  public broadcastMessage(message: string): void {
    this.fanOut(message);
  }

  async handleBroadcast(message: string): Promise<void> {
    this.broadcastMessage(message);
  }

  async fetch(request: Request): Promise<Response> {
    const config = this.getConfig();
    if (!config) {
      return new Response('Service misconfigured', { status: 503 });
    }

    if (request.method === 'POST' && new URL(request.url).pathname === '/broadcast') {
      const body = await request.json() as { event: string; payload: unknown };
      const message = JSON.stringify({ event: body.event, payload: body.payload });
      this.broadcastMessage(message);
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'content-type': 'application/json' },
      });
    }

    // Per-room connection cap, checked before accepting the socket.
    if (this.ctx.getWebSockets().length >= config.maxConnectionsPerRoom) {
      return new Response('Room is full', { status: 429, headers: { 'Retry-After': '5' } });
    }

    const webSocketPair = new WebSocketPair();
    const [client, server] = Object.values(webSocketPair);
    const roomId = request.headers.get('X-Pulse-Room-Id') || 'unknown';
    const userId = request.headers.get('X-Pulse-User-Id') || 'unknown';
    const scopes = (request.headers.get('X-Pulse-Scopes') || '')
      .split(',')
      .filter((s): s is PulseScope => s === 'read' || s === 'write');
    const features = decodeHeaderJson<PulseFeatureFlags>(request.headers.get('X-Pulse-Features'), {});
    const metadata = decodeHeaderJson<PulseMetadata>(request.headers.get('X-Pulse-Metadata'), {});
    const session: SessionData = {
      roomId,
      userId,
      scopes,
      features,
      metadata,
    };

    // Accept WebSocket and associate it with our Durable Object state
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(session);
    this.sessions.set(server, session);

    server.send(JSON.stringify({
      type: 'system',
      event: 'ready',
      roomId,
      userId,
      features,
      scopes,
    }));

    if (features.presenceSync && scopes.includes('read')) {
      server.send(JSON.stringify({
        type: 'presence',
        event: 'sync',
        users: this.getPresenceMembers(),
      }));
    }

    // Broadcast presence (join) to everyone currently connected
    if (features.presence !== false) {
      this.fanOut(JSON.stringify({
        type: 'presence',
        event: 'join',
        userId,
        metadata,
      }), server);
    }

    const headers = new Headers();
    if (request.headers.get('Sec-WebSocket-Protocol') === SUBPROTOCOL) {
      headers.set('Sec-WebSocket-Protocol', SUBPROTOCOL);
    }
    return new Response(null, {
      status: 101,
      headers,
      webSocket: client,
    });
  }

  // Called when a message is received from a WebSocket
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const config = this.getConfig();
    const session = this.sessions.get(ws);
    if (!config || !session) {
      ws.close(CLOSE_INTERNAL_ERROR, 'unavailable');
      return;
    }

    // 1. Rate limit (counts every message, heartbeats included).
    let bucket = this.buckets.get(ws);
    if (!bucket) {
      bucket = new TokenBucket(config.maxMessagesPerSec);
      this.buckets.set(ws, bucket);
    }
    if (!bucket.take()) {
      ws.close(CLOSE_POLICY_VIOLATION, 'rate limit exceeded');
      return;
    }

    // 2. Size limit.
    if (this.getMessageSize(message) > config.maxMessageBytes) {
      try {
        ws.send(JSON.stringify({ type: 'error', code: 'MESSAGE_TOO_LARGE', limit: config.maxMessageBytes }));
      } catch {
        // ignore
      }
      ws.close(CLOSE_MESSAGE_TOO_BIG, 'message too large');
      return;
    }

    if (this.isHeartbeatMessage(message)) {
      ws.send(JSON.stringify({
        type: 'system',
        event: 'pong',
        ts: Date.now(),
      }));
      return;
    }

    // 3. Scope: only tickets with `write` may publish. The room is fixed by the ticket.
    if (!session.scopes.includes('write')) {
      ws.send(JSON.stringify({ type: 'error', code: 'FORBIDDEN', reason: 'ticket has no write scope' }));
      return;
    }

    // Pass-through: clients are NOT authoritative; consumers must treat messages as hints.
    this.fanOut(message, ws, session.features.selfEcho === true);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean) {
    this.handleLeave(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'closing');
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket, error: unknown) {
    this.handleLeave(ws);
  }

  private handleLeave(ws: WebSocket) {
    const session = this.sessions.get(ws);
    this.buckets.delete(ws);
    if (session) {
      this.sessions.delete(ws);
      if (session.features.presence !== false) {
        this.fanOut(JSON.stringify({
          type: 'presence',
          event: 'leave',
          userId: session.userId,
          metadata: session.metadata,
        }), ws);
      }
    }
  }

  private getPresenceMembers(): PresenceMember[] {
    return Array.from(this.sessions.values()).map((session) => ({
      userId: session.userId,
      metadata: session.metadata,
    }));
  }

  private getMessageSize(message: string | ArrayBuffer): number {
    if (typeof message === 'string') {
      return new TextEncoder().encode(message).byteLength;
    }

    return message.byteLength;
  }

  private isHeartbeatMessage(message: string | ArrayBuffer): boolean {
    if (typeof message !== 'string') {
      return false;
    }

    try {
      const parsed = JSON.parse(message) as { type?: unknown; event?: unknown };
      return parsed.type === 'pulse' && parsed.event === 'ping';
    } catch {
      return false;
    }
  }
}
