/**
 * Command-line interface for the website status checker.
 *
 * Usage:
 *   tsx src/cli.ts <url> [--timeout=ms] [--retries=n] [--max-redirects=n]
 *                        [--ipv4|--ipv6] [--user-agent="..."] [--json]
 *
 * @module cli
 */

import { checkWebsite } from './checker/index.js';
import type { CheckerOptions, StatusReport } from './types/index.js';

/**
 * Parse command-line arguments into a target URL and checker options.
 *
 * @param argv - Raw process arguments (excluding node + script).
 * @returns The target and parsed options, plus a `json` output flag.
 */
function parseArgs(argv: string[]): {
  target: string | null;
  options: CheckerOptions;
  json: boolean;
} {
  const options: CheckerOptions = {};
  let target: string | null = null;
  let json = false;

  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
    } else if (arg === '--ipv4') {
      options.ipFamily = 4;
    } else if (arg === '--ipv6') {
      options.ipFamily = 6;
    } else if (arg.startsWith('--timeout=')) {
      options.timeout = Number.parseInt(arg.slice('--timeout='.length), 10);
    } else if (arg.startsWith('--retries=')) {
      options.retries = Number.parseInt(arg.slice('--retries='.length), 10);
    } else if (arg.startsWith('--max-redirects=')) {
      options.maxRedirects = Number.parseInt(
        arg.slice('--max-redirects='.length),
        10,
      );
    } else if (arg.startsWith('--user-agent=')) {
      options.userAgent = arg.slice('--user-agent='.length);
    } else if (!arg.startsWith('--')) {
      target = arg;
    }
  }

  return { target, options, json };
}

/**
 * Render a report as a compact, human-friendly summary.
 */
function renderHuman(report: StatusReport): string {
  const icon =
    report.status === 'UP' ? '✓' : report.status === 'WARNING' ? '!' : '✗';
  const lines: string[] = [];
  lines.push(`${icon} ${report.status}  ${report.url}`);
  if (report.finalUrl !== report.url) {
    lines.push(`  → final:      ${report.finalUrl} (${report.redirects} redirect${report.redirects === 1 ? '' : 's'})`);
  }
  if (report.httpStatus !== null) {
    lines.push(`  HTTP status:  ${report.httpStatus}`);
  }
  if (report.dns.ip) {
    lines.push(`  IP address:   ${report.dns.ip}`);
  }
  if (report.ssl.valid) {
    lines.push(`  SSL:          valid, expires ${report.ssl.expires} (${report.ssl.daysRemaining} days)`);
  } else if (report.ssl.expires) {
    lines.push(`  SSL:          INVALID (expires ${report.ssl.expires})`);
  }
  lines.push('  Timings (ms):');
  lines.push(`    DNS ${fmt(report.dnsLookup)}  TCP ${fmt(report.tcpConnect)}  TLS ${fmt(report.tlsHandshake)}  TTFB ${fmt(report.ttfb)}  Total ${fmt(report.responseTime)}`);
  if (report.error) {
    lines.push(`  Error:        ${report.error} (${report.errorCode})`);
  }
  return lines.join('\n');
}

/** Format a nullable number for display. */
function fmt(value: number | null): string {
  return value === null ? '—' : String(value);
}

/**
 * CLI entry point.
 */
async function main(): Promise<void> {
  const { target, options, json } = parseArgs(process.argv.slice(2));

  if (!target) {
    process.stderr.write(
      'Usage: check <url> [--timeout=ms] [--retries=n] [--max-redirects=n] [--ipv4|--ipv6] [--user-agent="..."] [--json]\n',
    );
    process.exitCode = 2;
    return;
  }

  const report = await checkWebsite(target, options);

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderHuman(report)}\n`);
  }

  // Exit code reflects status: 0 = UP, 1 = WARNING, 2 = DOWN.
  process.exitCode = report.status === 'UP' ? 0 : report.status === 'WARNING' ? 1 : 2;
}

main().catch((err) => {
  process.stderr.write(`Unexpected error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 3;
});
