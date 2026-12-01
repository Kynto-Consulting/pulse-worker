import { jwtVerify } from 'jose';
import { loadConfig, PulseConfig, PulseEnv } from './config';
import {
  SUBPROTOCOL,
  encodeHeaderJson,
  extractToken,
  isOriginAllowed,
  isValidId,
  normalizeFeatures,
  normalizeMetadata,
  normalizeScopes,
  timingSafeEqual,
} from './security';

// Export the Durable Object class so Cloudflare can bind to it
export { PulseBroker } from './broker';

export interface Env extends PulseEnv {
  PULSE_DO: DurableObjectNamespace;
}

function json(data: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...(init?.headers ?? {}),
    },
  });
}

async function verifyTicket(token: string, config: PulseConfig): Promise<Record<string, unknown> | null> {
  try {
    const key = new TextEncoder().encode(config.secret);
    const { payload } = await jwtVerify(token, key, {
      algorithms: ['HS256'],
      requiredClaims: ['exp'],
      clockTolerance: 5,
    });
    const now = Math.floor(Date.now() / 1000);
    const exp = payload.exp as number;
    const iat = typeof payload.iat === 'number' ? payload.iat : now;
    // Short-lived tickets only: reject tickets whose lifetime or remaining time exceeds the cap.
    if (exp - iat > config.maxTicketTtlSecs || exp - now > config.maxTicketTtlSecs) return null;
    return payload as Record<string, unknown>;
  } catch {
    return null; // never log the token or the reason
  }
}

export default {
  async fetch(request: Request, env: Env, _ctx?: ExecutionContext): Promise<Response> {
    const loaded = loadConfig(env);
    if (!loaded.ok) {
      // Refuse everything (including /health) while misconfigured. Names only, never values.
      return json({ ok: false, error: 'misconfigured', problems: loaded.errors }, { status: 503 });
    }
    const config = loaded.config;
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return json({ ok: true, service: 'pulse-worker' });
    }

    if (request.method === 'GET' && url.pathname === '/info') {
      return json({
        service: 'pulse-worker',
        auth: config.allowQueryToken
          ? ['subprotocol-token', 'bearer-token', 'query-token']
          : ['subprotocol-token', 'bearer-token'],
        subprotocol: SUBPROTOCOL,
        scopes: ['read', 'write'],
        features: ['presence', 'presenceSync', 'selfEcho', 'maxMessageBytes'],
        limits: {
          maxMessageBytes: config.maxMessageBytes,
          maxMessagesPerSec: config.maxMessagesPerSec,
          maxConnectionsPerRoom: config.maxConnectionsPerRoom,
          maxTicketTtlSecs: config.maxTicketTtlSecs,
        },
      });
    }

    if (request.method === 'POST' && url.pathname === '/broadcast') {
      const auth = request.headers.get('Authorization') ?? '';
      if (!auth.startsWith('Bearer ') || !(await timingSafeEqual(auth.slice(7), config.broadcastSecret))) {
        return new Response('Unauthorized', { status: 401 });
      }

      const declared = Number(request.headers.get('Content-Length') ?? '0');
      if (declared > config.maxMessageBytes) {
        return new Response('Payload too large', { status: 413 });
      }
      const raw = await request.text();
      if (new TextEncoder().encode(raw).byteLength > config.maxMessageBytes) {
        return new Response('Payload too large', { status: 413 });
      }

      let body: { roomId?: unknown; event?: unknown; payload?: unknown };
      try {
        body = JSON.parse(raw);
      } catch {
        return new Response('Invalid JSON', { status: 400 });
      }

      if (!body || !isValidId(body.roomId) || typeof body.event !== 'string' || !body.event) {
        return new Response('Missing or invalid roomId or event', { status: 400 });
      }

      const id = env.PULSE_DO.idFromName(body.roomId);
      const stub = env.PULSE_DO.get(id);

      return stub.fetch(new Request('https://internal/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: body.event, payload: body.payload }),
      }));
    }

    if (url.pathname !== '/ws') {
      return new Response('Not found', { status: 404 });
    }

    const upgradeHeader = request.headers.get('Upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 });
    }

    if (!isOriginAllowed(request.headers.get('Origin'), config.allowedOrigins)) {
      return new Response('Origin not allowed', { status: 403 });
    }

    const extracted = extractToken(request.headers, url, config.allowQueryToken);
    if (!extracted.ok) {
      return new Response(extracted.message, { status: extracted.status });
    }

    const claims = await verifyTicket(extracted.token, config);
    if (!claims) {
      return new Response('Invalid ticket', { status: 401 });
    }

    const roomId = claims.roomId;
    const userId = claims.userId;
    if (!isValidId(roomId) || !isValidId(userId)) {
      return new Response('Invalid ticket payload. Missing or malformed roomId or userId.', { status: 401 });
    }

    const scopes = normalizeScopes(claims.scopes);
    if (scopes === null) {
      return new Response('Invalid ticket payload. Malformed scopes.', { status: 401 });
    }
    if (scopes.length === 0) {
      return new Response('Ticket grants no usable scopes', { status: 403 });
    }
    const metadata = normalizeMetadata(claims.metadata);
    if (metadata === null) {
      return new Response('Invalid ticket payload. Metadata must be an object of at most 1024 bytes.', { status: 401 });
    }
    const features = normalizeFeatures(claims.features);

    // The room is ALWAYS the one in the ticket: the client cannot choose another.
    const id = env.PULSE_DO.idFromName(roomId);
    const stub = env.PULSE_DO.get(id);

    // Forward a sanitized request: drop credentials and any client-supplied X-Pulse-* headers.
    const forwardedHeaders = new Headers(request.headers);
    for (const name of Array.from(forwardedHeaders.keys())) {
      if (name.toLowerCase().startsWith('x-pulse-')) forwardedHeaders.delete(name);
    }
    forwardedHeaders.delete('Authorization');
    forwardedHeaders.delete('Sec-WebSocket-Protocol');
    if (extracted.via === 'subprotocol') {
      forwardedHeaders.set('Sec-WebSocket-Protocol', SUBPROTOCOL); // echoed by the DO, token never forwarded
    }
    forwardedHeaders.set('X-Pulse-Room-Id', roomId);
    forwardedHeaders.set('X-Pulse-User-Id', userId);
    forwardedHeaders.set('X-Pulse-Scopes', scopes.join(','));
    forwardedHeaders.set('X-Pulse-Features', encodeHeaderJson(features));
    forwardedHeaders.set('X-Pulse-Metadata', encodeHeaderJson(metadata));

    const forwardedUrl = new URL(request.url);
    forwardedUrl.searchParams.delete('token');

    return stub.fetch(new Request(forwardedUrl.toString(), {
      method: request.method,
      headers: forwardedHeaders,
    }));
  },
};
