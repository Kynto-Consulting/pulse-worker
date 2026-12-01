# Pulse Worker

![cloudflare workers](https://img.shields.io/badge/cloudflare-workers-f38020)
![durable objects](https://img.shields.io/badge/state-durable%20objects-1f2937)
![deploy ready](https://img.shields.io/badge/deploy-ready-10b981)

A minimal authenticated WebSocket broker built on Cloudflare Workers and Durable Objects.

`pulse-worker` is meant for teams that want to deploy their own custom WebSocket server quickly without handing over transport to a third-party realtime vendor.

It is a good fit for:

- collaborative boards
- block editors
- live dashboards
- internal tools with presence
- realtime notifications inside an existing product

It is not your database. It is the realtime edge transport layer.

## What you get

- WebSocket upgrade handling on `/ws`
- JWT validation before room join
- routing by `roomId` into a Durable Object
- room-level fan-out broadcasting
- optional presence join/leave events
- optional initial presence snapshot
- optional self-echo behavior
- heartbeat ping/pong support for clients
- health and info endpoints
- lightweight codebase that is easy to fork and customize

## Architecture

1. Your backend signs a short-lived JWT with `roomId` and `userId`.
2. The client connects to `/ws` using that token.
3. The worker validates the token with `PULSE_SECRET`.
4. The worker forwards the request to a Durable Object derived from `roomId`.
5. The Durable Object keeps active sockets for the room and broadcasts updates.

This keeps the source of truth in your own backend while the edge handles fast fan-out.

## Why Pulse instead of Ably?

Pulse exists for teams that want the realtime transport to live inside their own infrastructure instead of inside a managed vendor platform.

Why this can be attractive compared with Ably:

- the worker runs in your own Cloudflare account
- auth is your JWT, your secret, your room model
- the realtime edge endpoint sits on Cloudflare's network, which can reduce latency if the rest of your product is already close to Cloudflare
- you can customize connect rules, broadcasting, rate limits and payload handling in code
- there is no external vendor lock-in around room semantics or message flow

Free-tier economics are also different:

- Ably and similar services usually expose explicit plan limits around connections, channels, history or messages, and those limits can change over time
- Pulse on Cloudflare Workers uses the Cloudflare quota model instead, where the WebSocket handshake is counted as a Worker request
- on Workers Free, the commonly cited quota is around `100k` requests per day, so the relevant ceiling is roughly `100k` new socket handshakes per day for that specific quota category

That is why Pulse is often more attractive for products with many sessions and comparatively light message traffic. It is a different cost model than paying a dedicated realtime SaaS provider for connections and message throughput. Check current pricing pages before quoting exact numbers, because both Cloudflare and Ably can change plan limits.

In short:

- choose Pulse if you want control, edge locality and Cloudflare-native deployment
- choose Ably if you want a more fully managed vendor service and are comfortable with its product limits and pricing model

## Endpoints

### `GET /health`

Returns `{"ok": true, "service": "pulse-worker"}`. Returns `503` while required secrets are missing (see Security).

### `GET /info`

Returns worker capabilities, accepted auth modes, the WebSocket subprotocol and the active limits.

### `GET /ws`

Performs the WebSocket upgrade after checking, in this order: `Origin`, ticket (signature, expiry, lifetime), claims and scopes.
Failures return plain HTTP errors: `403` origin / no usable scopes, `401` ticket, `400` malformed subprotocol offer, `429` room full, `503` misconfigured.

Three ways to present the ticket (first match wins):

1. **Subprotocol (recommended for browsers; keeps the token out of URLs and logs):**
   `new WebSocket(url, ['pulse.v1', 'pulse.token.' + ticket])`. The worker answers with `Sec-WebSocket-Protocol: pulse.v1`.
   `pulse.v1` must be offered next to the token entry.
2. `Authorization: Bearer <ticket>` (non-browser clients).
3. `?token=<ticket>` (legacy, kept for compatibility with `@arubiku/pulse-lib`). Query strings can end up in proxy and access logs. This worker never logs
   them and does not forward them to the Durable Object, but intermediaries might. Disable it with `ALLOW_QUERY_TOKEN = "false"` once your clients
   use the subprotocol.

### `POST /broadcast`

Server-to-room publish. Header `Authorization: Bearer <PULSE_BROADCAST_SECRET>` (compared in constant time), body `{"roomId","event","payload"}`,
at most `PULSE_MAX_MESSAGE_BYTES`. Delivered to every socket in the room that holds the `read` scope.

## Security model

Clients are never authoritative. Anything a client with the `write` scope sends is relayed as-is, so consumers must treat room messages as
hints (for example "refresh") and fetch real state from their own backend.

### Secrets (no defaults)

`PULSE_SECRET` (signs/verifies tickets) and `PULSE_BROADCAST_SECRET` (authorizes `/broadcast`) are **not** in `wrangler.toml`.
Each must be at least 32 characters, different from the other and not a placeholder. If one is missing or weak, every route answers `503` with the
names of the problems (never the values).

### Ticket contract (JWT, HS256)

Your backend signs the ticket with `PULSE_SECRET`. Required: `exp`. Optional but recommended: `iat`.

```json
{
  "roomId": "board-123",
  "userId": "user-42",
  "scopes": ["read", "write"],
  "features": { "presence": true, "presenceSync": true, "selfEcho": false },
  "metadata": { "name": "Jane" },
  "exp": 1712189700
}
```

- Algorithm must be `HS256`. Other algorithms (including `none`) are rejected.
- `exp` is mandatory; `exp - iat` and `exp - now` must not exceed `PULSE_MAX_TICKET_TTL_SECS` (default 3600). Use minutes, not hours.
- `roomId` / `userId`: 1-128 chars from `A-Z a-z 0-9 _ . : -`. The socket joins **only** the room in the ticket.
- `scopes`: `read` (receive room messages and presence) and `write` (publish). A ticket without `scopes` is **read-only**. Unknown scopes are ignored;
  a ticket with no usable scope is rejected (`403`). Read-only sockets that send a message get `{"type":"error","code":"FORBIDDEN"}`.
- `features`: booleans `presence`, `presenceSync`, `selfEcho`. `metadata`: JSON object, at most 1024 bytes.

#### Relation to CML `cmlt1` tickets

CML's `cmlt1` tickets (Ed25519, payload `{v, eid, uuid, iat, exp, jti}`) prove admission to a Minecraft server event and are verified offline by a
server plugin. Pulse does **not** accept them: they carry no room/scope claims and verification would need a key-set fetch. The intended contract
is that the CML API, after authenticating the user, signs a **separate** short-lived Pulse JWT (`roomId` = event id, `userId` = CML user id,
`scopes: ["read"]` for players), and publishes queue changes through `/broadcast`. The endpoint that issues Pulse tickets lives in the CML API and is not part of this repo.

### Origin allowlist

`ALLOWED_ORIGINS` is a comma-separated list of exact origins (for example `https://app.example.com,http://localhost:3000`). There are no wildcards
(`*` is ignored) and the default is empty, which rejects every request that carries an `Origin` header. Requests with no `Origin` header (native
clients, servers) are allowed: the header only protects against hostile web pages, and the ticket is still required.

### Limits

| Variable | Default | Effect |
|---|---|---|
| `PULSE_MAX_MESSAGE_BYTES` | 65536 | Larger messages: error message then close `1009`. Also caps `/broadcast` bodies (`413`). |
| `PULSE_MAX_MESSAGES_PER_SEC` | 20 | Per connection token bucket (burst = value). Exceeded: close `1008`. Heartbeats count. |
| `PULSE_MAX_CONNECTIONS_PER_ROOM` | 200 | Extra connections get HTTP `429` with `Retry-After`. |
| `PULSE_MAX_TICKET_TTL_SECS` | 3600 | Maximum ticket lifetime. |
| `ALLOW_QUERY_TOKEN` | `true` | `false` disables `?token=`. |

Close codes used: `1008` rate limit, `1009` message too large, `1011` internal/misconfigured. Rate-limit state lives in memory of the room
Durable Object, so it resets if the object is evicted.

### Breaking changes from earlier versions

- Secrets must be supplied; the old `wrangler.toml` values are rejected on purpose.
- Tickets must carry `exp`.
- Tickets without `scopes` become read-only. Add `scopes: ["read","write"]` to tickets that must publish
  (with `@arubiku/pulse-lib`, pass `scopes`).
- Browser connections need their origin in `ALLOWED_ORIGINS`.
- A default message size cap (64 KiB) and rate limit now apply.


## Worker events

### Ready event

```json
{
  "type": "system",
  "event": "ready",
  "roomId": "board-123",
  "userId": "user-42",
  "features": {
    "presence": true,
    "presenceSync": true,
    "selfEcho": false
  }
}
```

### Heartbeat pong

If the client sends the internal heartbeat message:

```json
{
  "type": "pulse",
  "event": "ping"
}
```

the worker answers only to that socket with:

```json
{
  "type": "system",
  "event": "pong",
  "ts": 1712188800000
}
```

This helps clients detect dead sockets without broadcasting heartbeat traffic to the rest of the room.

### Presence sync

```json
{
  "type": "presence",
  "event": "sync",
  "users": [
    {
      "userId": "user-42",
      "metadata": {
        "name": "Jane"
      }
    }
  ]
}
```

### Presence join

```json
{
  "type": "presence",
  "event": "join",
  "userId": "user-42",
  "metadata": {
    "name": "Jane"
  }
}
```

### Presence leave

```json
{
  "type": "presence",
  "event": "leave",
  "userId": "user-42",
  "metadata": {
    "name": "Jane"
  }
}
```

### Message too large

If the client exceeds `PULSE_MAX_MESSAGE_BYTES` (the socket is then closed with code 1009):

```json
{
  "type": "error",
  "code": "MESSAGE_TOO_LARGE",
  "limit": 65536
}
```


## Quick start

### 1. Clone and install

```bash
npm install
```

### 2. Local secrets

```bash
cp .dev.vars.example .dev.vars        # .dev.vars is git-ignored
# put two different values of at least 32 chars, e.g. from:  openssl rand -base64 48
npm run dev                            # http://127.0.0.1:8787
```

### 3. Run the tests and checks

```bash
npm test
npm run typecheck
npx wrangler deploy --dry-run          # builds only, deploys nothing
```

### 4. Deploy (production)

```bash
npx wrangler login
npx wrangler secret put PULSE_SECRET            # paste a fresh random value (>= 32 chars)
npx wrangler secret put PULSE_BROADCAST_SECRET  # a different fresh random value
# edit [vars] in wrangler.toml: ALLOWED_ORIGINS, limits
npm run deploy
curl https://<your-worker>.workers.dev/health   # {"ok":true,...}; 503 means a secret is missing
```

Rotate secrets by running `wrangler secret put` again (tickets signed with the old `PULSE_SECRET` stop working).

## Environments

For staging use `[env.staging]` in `wrangler.toml` with its own name, its own secrets (`wrangler secret put NAME --env staging`) and its own
`ALLOWED_ORIGINS`. Note that `[vars]` is not inherited by named environments in Wrangler; repeat the vars you need.


## Example backend ticket generation

Use `@arubiku/pulse-lib` on your backend:

```ts
import { generatePulseTicket } from '@arubiku/pulse-lib';

const token = await generatePulseTicket({
  roomId: 'board-123',
  userId: 'user-42',
  secret: process.env.PULSE_SECRET!,
  expiresIn: '5m',            // exp is mandatory; keep it short
  scopes: ['read', 'write'],  // omit for a read-only ticket
  features: {
    presence: true,
    presenceSync: true,
    selfEcho: false,
  },
  metadata: {
    name: 'Jane',
    role: 'editor',
  },
});
```

## Example clients

### Native browser WebSocket

```ts
// The token travels in the subprotocol header, not in the URL.
const ws = new WebSocket('wss://your-worker.workers.dev/ws', ['pulse.v1', `pulse.token.${token}`]);

ws.onmessage = (event) => {
  console.log(JSON.parse(event.data));
};
```

### With `@arubiku/pulse-lib`

```ts
import { PulseClient } from '@arubiku/pulse-lib';

const client = new PulseClient('https://your-worker.workers.dev', token, {
  reconnectInterval: 1500,
});

client.on('presence', (event) => console.log(event));
client.on('message', (event) => console.log(event));
client.connect();
```

## Customization ideas

This repo is intentionally small so teams can fork and adapt it fast.

Common customizations:

- schema validation before broadcast
- scope-based room authorization
- write permissions vs read-only sockets
- room occupancy limits
- per-user rate limiting
- analytics hooks on connect and disconnect
- forwarding writes to your own API or queue
- server-side event enrichment before fan-out

## Project files

- [src/index.ts](src/index.ts)
  Token verification, request routing and HTTP endpoints.

- [src/broker.ts](src/broker.ts)
  Durable Object connection lifecycle and room broadcasting.

- [src/types.ts](src/types.ts)
  Shared token and session types.

- [wrangler.toml](wrangler.toml)
  Worker config, bindings and migration declarations.

## Troubleshooting

### `Invalid ticket`

The signing secret in your backend does not match `PULSE_SECRET` in the worker, the ticket has no `exp`, it is not HS256, or its lifetime exceeds `PULSE_MAX_TICKET_TTL_SECS`.

### `Expected Upgrade: websocket`

You are calling `/ws` as plain HTTP instead of opening a WebSocket.

### Clients connect but do not see each other

Check that they are using the same `roomId` inside the signed JWT.

### Presence is missing

Set `features.presence` and `features.presenceSync` in the token.

### Sender does not receive its own message

This is the default behavior. Enable `features.selfEcho = true` if you want message echo.

### Payload rejected as too large

Increase `PULSE_MAX_MESSAGE_BYTES` (default 65536) or send smaller deltas instead of large documents.

### Local dev works but prod fails

Check these first:

- worker URL mismatch
- wrong production secret
- frontend still pointing to localhost
- environment-specific Wrangler secret not configured

## Development checks

```bash
npm test
npm run typecheck
```

## Deploy checklist

1. rename the worker in [wrangler.toml](wrangler.toml)
2. `wrangler secret put PULSE_SECRET` and `PULSE_BROADCAST_SECRET` (distinct, >= 32 chars)
3. set `ALLOWED_ORIGINS` and review the limits in `[vars]`
4. `npx wrangler deploy --dry-run`, then `npm run deploy`
5. check `/health` returns `ok: true`
6. sign short-lived tickets (with `exp` and `scopes`) from your backend
7. connect clients to `/ws` using the subprotocol

## License

[MIT](LICENSE)
