// Configuration parsing and validation. Secrets have NO defaults: if they are
// missing or look like a placeholder, the worker refuses to serve traffic.

export interface PulseEnv {
  PULSE_SECRET?: string;
  PULSE_BROADCAST_SECRET?: string;
  ALLOWED_ORIGINS?: string;
  ALLOW_QUERY_TOKEN?: string;
  PULSE_MAX_TICKET_TTL_SECS?: string;
  PULSE_MAX_MESSAGE_BYTES?: string;
  PULSE_MAX_MESSAGES_PER_SEC?: string;
  PULSE_MAX_CONNECTIONS_PER_ROOM?: string;
}

export interface PulseConfig {
  secret: string;
  broadcastSecret: string;
  allowedOrigins: string[];
  allowQueryToken: boolean;
  maxTicketTtlSecs: number;
  maxMessageBytes: number;
  maxMessagesPerSec: number;
  maxConnectionsPerRoom: number;
}

export type ConfigResult =
  | { ok: true; config: PulseConfig }
  | { ok: false; errors: string[] };

export const MIN_SECRET_LENGTH = 32;

// Values that shipped in older versions of wrangler.toml or are obvious placeholders.
const INSECURE_VALUES = new Set([
  'super-secret-dev-key',
  'change-me-in-dashboard',
  'change-me',
  'changeme',
  'secret',
  'password',
]);

export const DEFAULTS = {
  maxTicketTtlSecs: 3600,
  maxMessageBytes: 65536,
  maxMessagesPerSec: 20,
  maxConnectionsPerRoom: 200,
} as const;

function secretProblem(name: string, value: string | undefined): string | null {
  if (!value) return `${name} is not set`;
  if (INSECURE_VALUES.has(value.toLowerCase())) return `${name} is a known placeholder value`;
  if (value.length < MIN_SECRET_LENGTH) return `${name} must be at least ${MIN_SECRET_LENGTH} characters`;
  return null;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, '').toLowerCase())
    .filter((o) => o !== '' && o !== '*' && o !== 'null');
}

export function loadConfig(env: PulseEnv): ConfigResult {
  const errors: string[] = [];
  const a = secretProblem('PULSE_SECRET', env.PULSE_SECRET);
  const b = secretProblem('PULSE_BROADCAST_SECRET', env.PULSE_BROADCAST_SECRET);
  if (a) errors.push(a);
  if (b) errors.push(b);
  if (!a && !b && env.PULSE_SECRET === env.PULSE_BROADCAST_SECRET) {
    errors.push('PULSE_SECRET and PULSE_BROADCAST_SECRET must be different');
  }
  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    config: {
      secret: env.PULSE_SECRET as string,
      broadcastSecret: env.PULSE_BROADCAST_SECRET as string,
      allowedOrigins: parseAllowedOrigins(env.ALLOWED_ORIGINS),
      allowQueryToken: (env.ALLOW_QUERY_TOKEN ?? 'true').toLowerCase() !== 'false',
      maxTicketTtlSecs: positiveInt(env.PULSE_MAX_TICKET_TTL_SECS, DEFAULTS.maxTicketTtlSecs),
      maxMessageBytes: positiveInt(env.PULSE_MAX_MESSAGE_BYTES, DEFAULTS.maxMessageBytes),
      maxMessagesPerSec: positiveInt(env.PULSE_MAX_MESSAGES_PER_SEC, DEFAULTS.maxMessagesPerSec),
      maxConnectionsPerRoom: positiveInt(env.PULSE_MAX_CONNECTIONS_PER_ROOM, DEFAULTS.maxConnectionsPerRoom),
    },
  };
}
