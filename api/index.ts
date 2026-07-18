/**
 * Vercel serverless entrypoint.
 *
 * Vercel does not run long-lived servers that `listen()` on a port; instead it
 * invokes an exported handler per request. This module reuses the exact routing
 * logic from {@link handleRequest} (the same code the standalone server uses),
 * so behaviour and the `/check` contract stay identical between `npm run dev`
 * and the deployed function.
 *
 * The handler signature — `(req, res)` with Node's `IncomingMessage` /
 * `ServerResponse` — is precisely what Vercel's Node runtime provides, so no
 * adaptation layer is needed.
 *
 * Note on persistence: Vercel's filesystem is ephemeral (only `/tmp` is
 * writable, and it is not shared across invocations). The downtime store already
 * degrades to in-memory on any write failure, and `DOWNTIME_STATE_FILE` points
 * it at `/tmp` in `vercel.json`, so downtime tracking works within a warm
 * instance but resets on cold starts — expected for this deploy target.
 *
 * @module api/index
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleRequest } from '../src/api/server.js';

/**
 * Vercel Node function handler. Delegates to the shared router and guards
 * against unexpected throws so a failed request never crashes the function.
 *
 * @param req - Incoming request provided by the Vercel Node runtime.
 * @param res - Response object provided by the Vercel Node runtime.
 */
export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    await handleRequest(req, res);
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    }
    res.end(
      JSON.stringify({
        error: 'Internal server error',
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}
