import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { BROADCAST, SECRET, makeEnv, sign, wsRequest } from './helpers';

const good = { roomId: 'event-1', userId: 'u1', scopes: ['read', 'write'] };
const ORIGIN = { Origin: 'https://app.example.com' };

describe('(a) secrets: no defaults, refuse to run', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['missing PULSE_SECRET', { PULSE_SECRET: undefined }],
    ['missing broadcast secret', { PULSE_BROADCAST_SECRET: undefined }],
    ['old placeholder secret', { PULSE_SECRET: 'super-secret-dev-key' }],
    ['old placeholder broadcast', { PULSE_BROADCAST_SECRET: 'change-me-in-dashboard' }],
    ['short secret', { PULSE_SECRET: 'short' }],
    ['identical secrets', { PULSE_BROADCAST_SECRET: SECRET }],
  ];
  for (const [name, over] of cases) {
    it(`503 on ${name}`, async () => {
      const { env } = makeEnv(over);
      for (const path of ['/health', '/ws']) {
        const res = await worker.fetch(wsRequest(path), env);
        expect(res.status).toBe(503);
      }
    });
  }

  it('does not echo secret values in the 503 body', async () => {
    const { env } = makeEnv({ PULSE_SECRET: 'super-secret-dev-key' });
    const body = await (await worker.fetch(new Request('https://pulse.test/health'), env)).text();
    expect(body).not.toContain('super-secret-dev-key');
  });
});

describe('(b) ticket scopes and room', () => {
  it('forwards scopes and the ticket room, ignoring client x-pulse headers', async () => {
    const { env, forwarded } = makeEnv();
    const token = await sign(good, { exp: '5m' });
    const res = await worker.fetch(wsRequest('/ws?room=other', { ...ORIGIN, Authorization: `Bearer ${token}`, 'X-Pulse-Room-Id': 'evil', 'X-Pulse-Scopes': 'write' }), env);
    expect(res.status).toBe(200);
    expect(forwarded[0].headers.get('X-Pulse-Room-Id')).toBe('event-1');
    expect(forwarded[0].headers.get('X-Pulse-Scopes')).toBe('read,write');
    expect(forwarded[0].headers.get('Authorization')).toBeNull();
  });

  it('missing scopes default to read-only', async () => {
    const { env, forwarded } = makeEnv();
    const token = await sign({ roomId: 'r', userId: 'u' }, { exp: '5m' });
    await worker.fetch(wsRequest('/ws', { ...ORIGIN, Authorization: `Bearer ${token}` }), env);
    expect(forwarded[0].headers.get('X-Pulse-Scopes')).toBe('read');
  });

  it('rejects malformed scopes and empty scopes', async () => {
    const { env } = makeEnv();
    const bad = await sign({ ...good, scopes: 'write' }, { exp: '5m' });
    expect((await worker.fetch(wsRequest('/ws', { ...ORIGIN, Authorization: `Bearer ${bad}` }), env)).status).toBe(401);
    const none = await sign({ ...good, scopes: ['admin'] }, { exp: '5m' });
    expect((await worker.fetch(wsRequest('/ws', { ...ORIGIN, Authorization: `Bearer ${none}` }), env)).status).toBe(403);
  });

  it('rejects malformed roomId', async () => {
    const { env } = makeEnv();
    const t = await sign({ ...good, roomId: 'a/../b' }, { exp: '5m' });
    expect((await worker.fetch(wsRequest('/ws', { ...ORIGIN, Authorization: `Bearer ${t}` }), env)).status).toBe(401);
  });
});

describe('(c) Origin allowlist', () => {
  it('rejects unlisted origin, accepts listed, accepts missing (non-browser)', async () => {
    const { env } = makeEnv();
    const token = await sign(good, { exp: '5m' });
    const h = { Authorization: `Bearer ${token}` };
    expect((await worker.fetch(wsRequest('/ws', { ...h, Origin: 'https://evil.example' }), env)).status).toBe(403);
    expect((await worker.fetch(wsRequest('/ws', { ...h, Origin: 'https://app.example.com' }), env)).status).toBe(200);
    expect((await worker.fetch(wsRequest('/ws', h), env)).status).toBe(200);
  });

  it('empty allowlist and star never match a browser origin', async () => {
    const token = await sign(good, { exp: '5m' });
    for (const allowed of ['', '*']) {
      const { env } = makeEnv({ ALLOWED_ORIGINS: allowed });
      const res = await worker.fetch(wsRequest('/ws', { Origin: 'https://app.example.com', Authorization: `Bearer ${token}` }), env);
      expect(res.status).toBe(403);
    }
  });
});

describe('(d) token transport', () => {
  it('accepts the token via Sec-WebSocket-Protocol and strips it before forwarding', async () => {
    const { env, forwarded } = makeEnv();
    const token = await sign(good, { exp: '5m' });
    const res = await worker.fetch(wsRequest('/ws', { ...ORIGIN, 'Sec-WebSocket-Protocol': `pulse.v1, pulse.token.${token}` }), env);
    expect(res.status).toBe(200);
    expect(forwarded[0].headers.get('Sec-WebSocket-Protocol')).toBe('pulse.v1');
    expect(JSON.stringify([...forwarded[0].headers])).not.toContain(token);
  });

  it('requires pulse.v1 to be offered alongside the token subprotocol', async () => {
    const { env } = makeEnv();
    const token = await sign(good, { exp: '5m' });
    const res = await worker.fetch(wsRequest('/ws', { ...ORIGIN, 'Sec-WebSocket-Protocol': `pulse.token.${token}` }), env);
    expect(res.status).toBe(400);
  });

  it('query token works by default (compat) but is not forwarded; can be disabled', async () => {
    const token = await sign(good, { exp: '5m' });
    const a = makeEnv();
    expect((await worker.fetch(wsRequest(`/ws?token=${token}`, ORIGIN), a.env)).status).toBe(200);
    expect(a.forwarded[0].url).not.toContain(token);
    const b = makeEnv({ ALLOW_QUERY_TOKEN: 'false' });
    expect((await worker.fetch(wsRequest(`/ws?token=${token}`, ORIGIN), b.env)).status).toBe(401);
  });

  it('rejects tickets with no exp or an excessive lifetime', async () => {
    const { env } = makeEnv();
    const noExp = await sign(good);
    expect((await worker.fetch(wsRequest('/ws', { ...ORIGIN, Authorization: `Bearer ${noExp}` }), env)).status).toBe(401);
    const long = await sign(good, { exp: '30d' });
    expect((await worker.fetch(wsRequest('/ws', { ...ORIGIN, Authorization: `Bearer ${long}` }), env)).status).toBe(401);
  });

  it('accepts non-ASCII metadata without throwing', async () => {
    const { env, forwarded } = makeEnv();
    const token = await sign({ ...good, metadata: { name: 'José Ñandú' } }, { exp: '5m' });
    const res = await worker.fetch(wsRequest('/ws', { ...ORIGIN, Authorization: `Bearer ${token}` }), env);
    expect(res.status).toBe(200);
    expect(decodeURIComponent(forwarded[0].headers.get('X-Pulse-Metadata') as string)).toContain('José');
  });
});

describe('(f) ticket verification', () => {
  it('rejects wrong secret, expired, other algorithms and alg none', async () => {
    const { env } = makeEnv();
    const h = (t: string) => ({ ...ORIGIN, Authorization: `Bearer ${t}` });
    const wrong = await sign(good, { exp: '5m', secret: 'x'.repeat(40) });
    expect((await worker.fetch(wsRequest('/ws', h(wrong)), env)).status).toBe(401);
    const expired = await sign(good, { exp: Math.floor(Date.now() / 1000) - 60 });
    expect((await worker.fetch(wsRequest('/ws', h(expired)), env)).status).toBe(401);
    const hs512 = await sign(good, { exp: '5m', alg: 'HS512' });
    expect((await worker.fetch(wsRequest('/ws', h(hs512)), env)).status).toBe(401);
    const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=/g, '');
    const none = `${b64({ alg: 'none' })}.${b64({ ...good, exp: 9999999999 })}.`;
    expect((await worker.fetch(wsRequest('/ws', h(none)), env)).status).toBe(401);
  });

  it('/broadcast requires the exact broadcast secret and a valid body', async () => {
    const { env } = makeEnv();
    const post = (auth: string | null, body: unknown) =>
      worker.fetch(new Request('https://pulse.test/broadcast', {
        method: 'POST',
        headers: auth ? { Authorization: auth } : {},
        body: JSON.stringify(body),
      }), env);
    expect((await post(null, {})).status).toBe(401);
    expect((await post(`Bearer ${SECRET}`, { roomId: 'r', event: 'e' })).status).toBe(401);
    expect((await post(`Bearer ${BROADCAST}x`, { roomId: 'r', event: 'e' })).status).toBe(401);
    expect((await post(`Bearer ${BROADCAST}`, { roomId: 'bad room', event: 'e' })).status).toBe(400);
    expect((await post(`Bearer ${BROADCAST}`, { roomId: 'r', event: 'e', payload: 'x'.repeat(70000) })).status).toBe(413);
    expect((await post(`Bearer ${BROADCAST}`, { roomId: 'r', event: 'e', payload: 1 })).status).toBe(200);
  });
});
