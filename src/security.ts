import { PulseFeatureFlags, PulseMetadata, PulseScope } from './types';

export const SUBPROTOCOL = 'pulse.v1';
export const TOKEN_SUBPROTOCOL_PREFIX = 'pulse.token.';
const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_METADATA_BYTES = 1024;

export function isValidId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value);
}

/** Constant-time string comparison (both sides hashed first so length does not leak). */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export type TokenVia = 'subprotocol' | 'bearer' | 'query';
export type TokenExtraction =
  | { ok: true; token: string; via: TokenVia }
  | { ok: false; status: number; message: string };

export function extractToken(headers: Headers, url: URL, allowQueryToken: boolean): TokenExtraction {
  const protoHeader = headers.get('Sec-WebSocket-Protocol');
  if (protoHeader) {
    const offered = protoHeader.split(',').map((p) => p.trim());
    const tokenProto = offered.find((p) => p.startsWith(TOKEN_SUBPROTOCOL_PREFIX));
    if (tokenProto) {
      if (!offered.includes(SUBPROTOCOL)) {
        return { ok: false, status: 400, message: `Offer "${SUBPROTOCOL}" alongside the token subprotocol` };
      }
      const token = tokenProto.slice(TOKEN_SUBPROTOCOL_PREFIX.length);
      if (token) return { ok: true, token, via: 'subprotocol' };
    }
  }

  const auth = headers.get('Authorization');
  if (auth?.startsWith('Bearer ')) {
    const token = auth.slice('Bearer '.length).trim();
    if (token) return { ok: true, token, via: 'bearer' };
  }

  const q = url.searchParams.get('token');
  if (q) {
    if (!allowQueryToken) {
      return { ok: false, status: 401, message: 'Token in query string is disabled; use the Sec-WebSocket-Protocol header' };
    }
    return { ok: true, token: q, via: 'query' };
  }

  return { ok: false, status: 401, message: 'Missing ticket (JWT token)' };
}

/**
 * Origin check. A request without an Origin header (non-browser client) passes:
 * the Origin header only defends against hostile web pages, and the ticket is still required.
 * A present Origin must be in the allowlist; an empty allowlist rejects every browser origin.
 */
export function isOriginAllowed(origin: string | null, allowed: string[]): boolean {
  if (origin === null) return true;
  return allowed.includes(origin.trim().replace(/\/+$/, '').toLowerCase());
}

const KNOWN_SCOPES: PulseScope[] = ['read', 'write'];

/** Missing scopes => read-only (least privilege). Unknown scopes are ignored. null => malformed. */
export function normalizeScopes(raw: unknown): PulseScope[] | null {
  if (raw === undefined) return ['read'];
  if (!Array.isArray(raw) || raw.some((s) => typeof s !== 'string')) return null;
  return KNOWN_SCOPES.filter((s) => (raw as string[]).includes(s));
}

export function normalizeFeatures(raw: unknown): PulseFeatureFlags {
  const out: PulseFeatureFlags = {};
  if (raw && typeof raw === 'object') {
    const r = raw as Record<string, unknown>;
    for (const k of ['presence', 'presenceSync', 'selfEcho'] as const) {
      if (typeof r[k] === 'boolean') out[k] = r[k] as boolean;
    }
  }
  return out;
}

/** Returns null when metadata is not a plain object or exceeds the size cap. */
export function normalizeMetadata(raw: unknown): PulseMetadata | null {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const size = new TextEncoder().encode(JSON.stringify(raw)).byteLength;
  return size <= MAX_METADATA_BYTES ? (raw as PulseMetadata) : null;
}

export function encodeHeaderJson(value: unknown): string {
  return encodeURIComponent(JSON.stringify(value));
}

export function decodeHeaderJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(decodeURIComponent(raw)) as T;
  } catch {
    return fallback;
  }
}

/** Token bucket: `perSec` messages per second with a burst of `perSec`. */
export class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(private perSec: number, now: number = Date.now()) {
    this.tokens = perSec;
    this.last = now;
  }
  take(now: number = Date.now()): boolean {
    this.tokens = Math.min(this.perSec, this.tokens + ((now - this.last) / 1000) * this.perSec);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
