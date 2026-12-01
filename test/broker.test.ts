import { describe, expect, it } from 'vitest';
import { PulseBroker } from '../src/broker';
import { TokenBucket, timingSafeEqual } from '../src/security';
import { BROADCAST, SECRET } from './helpers';

function fakeWs(session: any) {
  const sent: string[] = [];
  const ws: any = {
    sent,
    closed: null as null | [number, string],
    send: (m: string) => sent.push(m),
    close: (c: number, r: string) => { ws.closed = [c, r]; },
    deserializeAttachment: () => session,
  };
  return ws;
}

function room(sessions: any[], over: Record<string, string> = {}) {
  const sockets = sessions.map(fakeWs);
  const ctx: any = { getWebSockets: () => sockets };
  const env: any = { PULSE_SECRET: SECRET, PULSE_BROADCAST_SECRET: BROADCAST, ...over };
  return { broker: new PulseBroker(ctx, env), sockets };
}

const s = (userId: string, scopes: string[]) => ({ roomId: 'r', userId, scopes, features: {} });

describe('(b) scopes in the Durable Object', () => {
  it('read-only socket cannot publish; writer reaches only readers', async () => {
    const { broker, sockets } = room([s('ro', ['read']), s('rw', ['read', 'write']), s('w', ['write'])]);
    const [ro, rw, wonly] = sockets;
    await broker.webSocketMessage(ro, 'hello');
    expect(JSON.parse(ro.sent[0]).code).toBe('FORBIDDEN');
    expect(rw.sent).toHaveLength(0);

    await broker.webSocketMessage(rw, 'hi');
    expect(ro.sent[ro.sent.length - 1]).toBe('hi');
    expect(wonly.sent).toHaveLength(0);
    expect(rw.sent).toHaveLength(0);
  });

  it('server-side broadcast only reaches readers', () => {
    const { broker, sockets } = room([s('a', ['read']), s('b', ['write'])]);
    broker.broadcastMessage('x');
    expect(sockets[0].sent).toEqual(['x']);
    expect(sockets[1].sent).toEqual([]);
  });
});

describe('(e) limits', () => {
  it('closes with 1009 on oversized message', async () => {
    const { broker, sockets } = room([s('rw', ['read', 'write'])], { PULSE_MAX_MESSAGE_BYTES: '10' });
    await broker.webSocketMessage(sockets[0], 'x'.repeat(11));
    expect(sockets[0].closed?.[0]).toBe(1009);
    expect(JSON.parse(sockets[0].sent[0]).code).toBe('MESSAGE_TOO_LARGE');
  });

  it('applies a default size cap when none is configured', async () => {
    const { broker, sockets } = room([s('rw', ['read', 'write'])]);
    await broker.webSocketMessage(sockets[0], 'x'.repeat(70000));
    expect(sockets[0].closed?.[0]).toBe(1009);
  });

  it('closes with 1008 when the per-connection rate is exceeded', async () => {
    const { broker, sockets } = room([s('rw', ['read', 'write'])], { PULSE_MAX_MESSAGES_PER_SEC: '3' });
    for (let i = 0; i < 3; i++) await broker.webSocketMessage(sockets[0], 'm');
    expect(sockets[0].closed).toBeNull();
    await broker.webSocketMessage(sockets[0], 'm');
    expect(sockets[0].closed?.[0]).toBe(1008);
  });

  it('answers heartbeat pings only to the sender', async () => {
    const { broker, sockets } = room([s('a', ['read', 'write']), s('b', ['read'])]);
    await broker.webSocketMessage(sockets[0], JSON.stringify({ type: 'pulse', event: 'ping' }));
    expect(JSON.parse(sockets[0].sent[0]).event).toBe('pong');
    expect(sockets[1].sent).toHaveLength(0);
  });

  it('refuses a new connection when the room is full (429) and when misconfigured (503)', async () => {
    const { broker } = room([s('a', ['read'])], { PULSE_MAX_CONNECTIONS_PER_ROOM: '1' });
    expect((await broker.fetch(new Request('https://internal/ws'))).status).toBe(429);
    const bad = room([], { PULSE_SECRET: '' });
    expect((await bad.broker.fetch(new Request('https://internal/ws'))).status).toBe(503);
  });

  it('TokenBucket refills over time', () => {
    const b = new TokenBucket(2, 0);
    expect([b.take(0), b.take(0), b.take(0)]).toEqual([true, true, false]);
    expect(b.take(1000)).toBe(true);
  });
});

describe('timingSafeEqual', () => {
  it('compares correctly', async () => {
    expect(await timingSafeEqual('abc', 'abc')).toBe(true);
    expect(await timingSafeEqual('abc', 'abd')).toBe(false);
    expect(await timingSafeEqual('abc', 'abcd')).toBe(false);
  });
});
