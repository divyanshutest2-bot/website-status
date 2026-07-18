# Website Status Checker

A production-grade utility that determines whether a website is **online**,
**degraded**, or **offline** — similar in spirit to *IsItDownRightNow*, but with a
modern, modular, strongly-typed architecture.

Instead of relying on a single HTTP request, the checker runs a multi-step
validation pipeline (DNS → TCP → SSL → HTTP) and returns a rich, structured JSON
report. It is built on **Node.js**, **TypeScript**, and the platform's native
APIs (`fetch`, `dns`, `net`, `tls`) — no heavy monitoring dependencies.

---

## Features

- **DNS resolution** with IPv4/IPv6 support, timing, and literal-IP short-circuit.
- **TCP connectivity** probing of ports 443 and 80 (concurrent), with connect timing.
- **SSL/TLS validation**: certificate presence, trust, hostname match, expiry, and
  days-remaining — measured via a real handshake.
- **HTTP request** via native `fetch` with:
  - `HEAD` first, automatic fallback to `GET` (including when a server *stalls* on HEAD),
  - manual redirect following (max 5), loop detection, and final-URL capture,
  - configurable timeout (default 10 s), retries with **exponential backoff + jitter**,
  - custom `User-Agent`.
- **Status classification**: `UP` / `WARNING` / `DOWN` per the documented status-code rules.
- **Fine-grained performance timings**: DNS, TCP, TLS handshake, TTFB, and total.
- **Never crashes** — every outcome (invalid URL, timeout, DNS failure, SSL failure,
  redirect loop, rate limiting, `ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, socket hang-up)
  is returned as structured JSON.

---

## Project structure

```
src/
  checker/
    dns.ts          # Step 1 — DNS resolution
    tcp.ts          # Step 2 — TCP connectivity
    ssl.ts          # Step 3 — SSL/TLS validation
    http.ts         # Step 4/5 — HTTP request + redirects
    status.ts       #          — UP/WARNING/DOWN classification
    performance.ts  # Step 6 — timing aggregation
    index.ts        # Step 7 — pipeline orchestrator (public API)
  utils/
    url.ts          # URL normalization + hostname validation
    timing.ts       # High-resolution timing helpers
    errors.ts       # OS/Node error-code normalization
    retry.ts        # Retry with exponential backoff + jitter
    options.ts      # Option resolution + defaults
  types/
    index.ts        # Shared, strongly-typed contracts
  api/
    server.ts       # Minimal dependency-free HTTP API + interactive UI
    downtime-store.ts # Persistent per-URL outage tracking
  cli.ts            # Command-line interface
test/               # Unit tests (node:test)
```

Each module has a single responsibility.

---

## Installation

```bash
npm install
```

Requires **Node.js ≥ 18** (for the native Fetch API).

---

## Usage

### Programmatic

```ts
import { checkWebsite } from './src/checker/index.js';

const report = await checkWebsite('google.com', {
  timeout: 10_000,
  maxRedirects: 5,
  retries: 2,
  userAgent: 'MyMonitor/1.0',
  ipFamily: 0, // 0 = either, 4 = IPv4, 6 = IPv6
});

console.log(report.status); // 'UP' | 'WARNING' | 'DOWN'
```

### CLI

```bash
# Human-readable
npm run check -- google.com

# JSON output
npm run check -- github.com --json

# Options
npm run check -- example.com --timeout=8000 --retries=1 --max-redirects=3 --ipv4
```

Exit codes: `0` = UP, `1` = WARNING, `2` = DOWN, `3` = unexpected error.

### HTTP API

```bash
npm run build && npm start   # listens on http://localhost:3000 (PORT env to override)
```

| Method | Path                    | Description                          |
| ------ | ----------------------- | ------------------------------------ |
| GET    | `/health`               | Liveness probe → `{ "ok": true }`    |
| GET    | `/check?url=<url>`      | Check a site; options as query params |
| POST   | `/check`                | Body: `{ "url": "...", "options": {} }` |
| GET    | `/favicon.ico`          | Brand icon (SVG)                     |

---

## API guide — "is this website down?"

The endpoint you want is **`GET /check?url=<domain>`**. It returns JSON; the
single field that answers the question is **`status`**.

| `status`    | Meaning                                                    | Treat as |
| ----------- | ---------------------------------------------------------- | -------- |
| `"UP"`      | Site responded normally (2xx/3xx, and 401/403)              | **Online** |
| `"WARNING"` | Site responded, but with an error code (429, 5xx)           | Online but degraded |
| `"DOWN"`    | Unreachable — DNS failure, refused, timeout, TLS failure    | **Offline** |

So the minimal check is `status !== "DOWN"` for "is it reachable", or
`status === "UP"` for "is it fully healthy".

### CORS

The API sends `Access-Control-Allow-Origin: *` on all JSON responses and handles
`OPTIONS` preflight, so you can call it **directly from browser JavaScript** on
any origin. It is read-only and takes no credentials.

### Quick examples

**curl**

```bash
# Full report
curl "http://localhost:3000/check?url=google.com"

# Just the status
curl -s "http://localhost:3000/check?url=google.com" | jq -r .status

# With options
curl -X POST http://localhost:3000/check \
  -H 'Content-Type: application/json' \
  -d '{"url":"example.com","options":{"timeout":8000}}'
```

**Browser / Node (fetch)**

```js
async function isSiteDown(url) {
  const res = await fetch(
    `http://localhost:3000/check?url=${encodeURIComponent(url)}`
  );
  if (!res.ok) throw new Error(`API error ${res.status}`);
  const data = await res.json();

  return {
    down: data.status === 'DOWN',
    status: data.status,          // UP | WARNING | DOWN
    httpStatus: data.httpStatus,  // e.g. 200, or null if unreachable
    responseTime: data.responseTime,
    reason: data.error,           // human-readable reason, null when fine
  };
}

const result = await isSiteDown('google.com');
console.log(result.down ? 'Site is DOWN' : `Site is ${result.status}`);
```

**Python**

```python
import requests

def is_site_down(url: str) -> bool:
    r = requests.get("http://localhost:3000/check", params={"url": url}, timeout=20)
    r.raise_for_status()
    return r.json()["status"] == "DOWN"

print("DOWN" if is_site_down("google.com") else "UP")
```

### Query options

All optional, usable as query params on `GET` or inside `options` on `POST`:

| Option         | Type            | Default | Description                        |
| -------------- | --------------- | ------- | ---------------------------------- |
| `timeout`      | number (ms)     | `10000` | Per-operation timeout              |
| `maxRedirects` | number          | `5`     | Redirects to follow before failing |
| `retries`      | number          | `2`     | Retry attempts on transient errors |
| `userAgent`    | string          | built-in| Custom `User-Agent` header         |
| `ipFamily`     | `4` \| `6`      | auto    | Force IPv4 or IPv6                 |

```bash
curl "http://localhost:3000/check?url=example.com&timeout=5000&retries=1&ipFamily=4"
```

### Responses you should handle

| HTTP | When                                   | Body                                    |
| ---- | -------------------------------------- | --------------------------------------- |
| 200  | Check completed (site may be UP or DOWN) | Full report (see schema below)         |
| 400  | Missing/invalid `url`, or bad JSON body | `{ "error": "..." }`                    |
| 500  | Unexpected server error                 | `{ "error": "...", "message": "..." }`  |

**Important:** a site being **down still returns HTTP 200** — the check
succeeded, its *result* is `DOWN`. Only inspect `status` to judge the site;
use the HTTP code to judge the *API call itself*.

```js
const res = await fetch(url);
if (!res.ok) { /* the API failed — not the site */ }
const data = await res.json();
if (data.status === 'DOWN') { /* the site is down */ }
```

---

## Output schema

```jsonc
{
  "status": "UP",                       // UP | WARNING | DOWN
  "url": "https://google.com/",
  "finalUrl": "https://www.google.com/",
  "httpStatus": 200,
  "responseTime": 245,                  // ms
  "dnsLookup": 24,                      // ms
  "tcpConnect": 38,                     // ms
  "tlsHandshake": 52,                   // ms
  "ttfb": 180,                          // ms
  "ssl": {
    "valid": true,
    "expires": "2026-09-21",
    "daysRemaining": 183
  },
  "dns": {
    "resolved": true,
    "ip": "104.21.0.1"
  },
  "redirects": 1,
  "error": null,                        // human-readable reason, or null
  "errorCode": null,                    // stable machine code, or null
  "checkedAt": "2026-07-17T09:43:23.255Z"
}
```

> The **HTTP API** additionally attaches a `downtime` object to each `/check`
> response (see below). The core `checkWebsite()` function stays stateless and
> does not include it.

### Downtime tracking (API only)

Repeated `/check` calls for the same URL are correlated over time so the API can
report how long a site has been continuously down:

```jsonc
"downtime": {
  "downSince": "2026-07-17T10:25:23.834Z", // first failed check of this outage (or null)
  "downtimeSeconds": 42                    // seconds down, climbing across checks (or null)
}
```

- On the **first** DOWN check, the outage start is recorded; `downtimeSeconds`
  begins at `0` (the UI shows *"Down for less than a minute"*).
- On **subsequent** DOWN checks, the original `downSince` is preserved and the
  elapsed time grows.
- When the site returns **UP** (or WARNING — the server responded, so it is
  reachable), the outage is cleared and both fields become `null`; the next
  outage starts fresh.

State is persisted to a small JSON file (`.downtime-state.json` by default,
overridable via the `DOWNTIME_STATE_FILE` env var) so tracking **survives
process restarts** — no database required.

The browser UI at `/` renders a **live-updating counter** next to the DOWN badge
that ticks up in real time (seconds → minutes → hours → days), and shows
*"Online · last checked …"* for reachable sites.

### Status classification

| Classification | HTTP codes / conditions |
| -------------- | ----------------------- |
| **UP**         | 200, 201, 202, 204, 301, 302, 307, 308, 401, 403 (and other 2xx/3xx) |
| **WARNING**    | 429, 500, 502, 503, 504 (and other 4xx/5xx) |
| **DOWN**       | DNS failure, connection refused/timeout, network unreachable, SSL handshake failure, redirect loop |

### Error codes

`INVALID_URL`, `DNS_RESOLUTION_FAILED`, `SERVER_UNREACHABLE`, `CONNECTION_REFUSED`,
`CONNECTION_TIMEOUT`, `NETWORK_UNREACHABLE`, `SSL_HANDSHAKE_FAILED`, `SSL_INVALID`,
`REDIRECT_LOOP`, `TOO_MANY_REDIRECTS`, `RATE_LIMITED`, `ECONNRESET`,
`SOCKET_HANG_UP`, `REQUEST_FAILED`, `UNKNOWN`.

---

## Configuration

| Option           | Default  | Description                                   |
| ---------------- | -------- | --------------------------------------------- |
| `timeout`        | `10000`  | Per-operation timeout (ms)                    |
| `maxRedirects`   | `5`      | Maximum redirects before failing              |
| `retries`        | `2`      | Additional attempts on transient failures     |
| `retryBaseDelay` | `300`    | Base backoff delay (ms)                       |
| `retryMaxDelay`  | `5000`   | Maximum backoff delay (ms)                    |
| `userAgent`      | built-in | Custom `User-Agent` header                    |
| `ipFamily`       | `0`      | `0` = either, `4` = IPv4, `6` = IPv6          |
| `ports`          | `[443,80]` | TCP ports to probe                          |

---

## Development

```bash
npm run typecheck   # tsc --noEmit
npm test            # node:test unit tests
npm run build       # emit to dist/
npm run dev         # run the API with tsx (no build step)
```

---

## Design notes

- **Timeouts** are enforced with `AbortController` for `fetch` and socket-level
  timeouts for TCP/TLS, so no operation can hang indefinitely.
- **HEAD → GET fallback** triggers on both `405/501/400` responses *and* a HEAD
  stall (real servers such as `neverssl.com` accept the connection but never reply
  to HEAD); the HEAD probe is given half the timeout budget so the GET fallback
  still fits within the overall deadline.
- **Retries** apply only to *transient* conditions (timeouts, `ECONNRESET`, etc.).
  Permanent failures (DNS not found, connection refused, invalid certificate) fail
  fast without wasting retry budget.
- **SSL validation** performs a strict (verified) handshake first; on failure it
  retries leniently so it can still read the certificate and report *why* it is
  invalid (expired / hostname mismatch / untrusted).

## License

MIT
