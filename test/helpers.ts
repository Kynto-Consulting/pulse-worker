import { SignJWT } from 'jose';

// Test-only values generated for this suite; not real secrets.
export const SECRET = 'test-secret-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const BROADCAST = 'test-broadcast-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

export async function sign(claims: Record<string, unknown>, opts: { secret?: string; exp?: string | number; alg?: string } = {}) {
  let jwt = new SignJWT(claims).setProtectedHeader({ alg: opts.alg ?? 'HS256' }).setIssuedAt();
  if (opts.exp !== undefined) jwt = jwt.setExpirationTime(opts.exp);
  return jwt.sign(new TextEncoder().encode(opts.secret ?? SECRET));
}

export function makeEnv(over: Record<string, unknown> = {}) {
  const forwarded: Request[] = [];
  const env = {
    PULSE_SECRET: SECRET,
    PULSE_BROADCAST_SECRET: BROADCAST,
    ALLOWED_ORIGINS: 'https://app.example.com',
    PULSE_DO: {
      idFromName: (n: string) => n,
      get: () => ({
        fetch: async (r: Request) => {
          forwarded.push(r);
          return new Response('forwarded', { status: 200 });
        },
      }),
    },
    ...over,
  };
  return { env: env as any, forwarded };
}

export function wsRequest(path: string, headers: Record<string, string> = {}) {
  return new Request(`https://pulse.test${path}`, { headers: { Upgrade: 'websocket', ...headers } });
}
