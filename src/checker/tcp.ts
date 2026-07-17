/**
 * TCP connectivity step.
 *
 * Probes one or more ports on a resolved IP address to determine whether the
 * server accepts TCP connections, measuring the connect time for each.
 *
 * @module checker/tcp
 */

import net from 'node:net';
import type {
  ResolvedCheckerOptions,
  TcpPortResult,
  TcpResult,
} from '../types/index.js';
import { elapsedMs, now } from '../utils/timing.js';
import { extractMessage } from '../utils/errors.js';

/**
 * Attempt TCP connections to the configured ports on the given address.
 *
 * All ports are probed concurrently. The step succeeds if *any* port is
 * reachable. The aggregate `connectTime` is the fastest successful connect.
 *
 * @param address - The IP address (or hostname) to connect to.
 * @param options - Resolved options (uses `ports` and `timeout`).
 * @returns A {@link TcpResult}. Never throws.
 */
export async function checkTcp(
  address: string,
  options: ResolvedCheckerOptions,
): Promise<TcpResult> {
  const results = await Promise.all(
    options.ports.map((port) => probePort(address, port, options.timeout)),
  );

  const reachablePorts = results.filter((r) => r.reachable && r.connectTime !== null);
  const fastest =
    reachablePorts.length > 0
      ? Math.min(...reachablePorts.map((r) => r.connectTime as number))
      : null;

  return {
    reachable: reachablePorts.length > 0,
    ports: results,
    connectTime: fastest,
  };
}

/**
 * Probe a single TCP port, measuring connect time.
 *
 * The socket is torn down immediately upon a successful connection — we only
 * care whether the three-way handshake completes.
 *
 * @param address - The IP address or hostname.
 * @param port - The TCP port to probe.
 * @param timeout - Connection timeout in milliseconds.
 * @returns A {@link TcpPortResult} for this port.
 */
export function probePort(
  address: string,
  port: number,
  timeout: number,
): Promise<TcpPortResult> {
  return new Promise((resolve) => {
    const start = now();
    // `net.connect` supports both IPv4 and IPv6 addresses transparently.
    const socket = new net.Socket();
    let settled = false;

    /** Resolve exactly once and clean up the socket. */
    const finish = (result: TcpPortResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeout);

    socket.once('connect', () => {
      finish({
        port,
        reachable: true,
        connectTime: elapsedMs(start),
        error: null,
      });
    });

    socket.once('timeout', () => {
      finish({
        port,
        reachable: false,
        connectTime: null,
        error: 'Connection timed out',
      });
    });

    socket.once('error', (err: Error) => {
      finish({
        port,
        reachable: false,
        connectTime: null,
        error: extractMessage(err),
      });
    });

    socket.connect({ host: address, port });
  });
}
