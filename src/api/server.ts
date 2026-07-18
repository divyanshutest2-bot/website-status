/**
 * Minimal HTTP API exposing the website status checker.
 *
 * Endpoints:
 *   GET /health          → { ok: true }
 *   GET /check?url=...    → StatusReport (JSON)
 *   POST /check          → body { url, options? } → StatusReport (JSON)
 *
 * Built on the Node `http` module — no framework — to keep the dependency
 * surface minimal as required.
 *
 * @module api/server
 */

import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { checkWebsite } from '../checker/index.js';
import type {
  CheckerOptions,
  StatusReport,
  StatusReportWithDowntime,
} from '../types/index.js';
import { DowntimeStore } from './downtime-store.js';

/** The port the server listens on (overridable via PORT env var). */
const PORT = Number.parseInt(process.env.PORT ?? '3000', 10);

/**
 * Process-wide downtime tracker. Persists first-failed timestamps per URL so
 * the API can report how long a site has been continuously down.
 */
const downtimeStore = new DowntimeStore(
  process.env.DOWNTIME_STATE_FILE ?? '.downtime-state.json',
);

/** Maximum accepted request body size (64 KiB) to guard against abuse. */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * CORS headers applied to JSON responses.
 *
 * The API is public and read-only (it performs outbound checks and returns a
 * report; it stores no user data and requires no credentials), so allowing any
 * origin lets the endpoint be called directly from browser JavaScript on other
 * sites. Credentials are deliberately not allowed.
 */
const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

/**
 * The interactive single-page UI served at `/`. Self-contained (inline CSS and
 * JS, no external assets) so the API needs no static-file hosting. The page
 * calls the same `/check` endpoint the API exposes.
 */
const LANDING_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Website Status Checker</title>
  <!-- Inline SVG favicon: the brand pulse mark on a violet tile. No external file. -->
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%235b54e0'/%3E%3Cpath d='M27 16h-4l-3 8-6-16-3 8H4' fill='none' stroke='%23fff' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E" />
  <style>
    :root {
      /* ============================================================
         LIGHT THEME — single source of truth. Every section consumes
         these tokens; there are no hardcoded greys or dark remnants.
         ============================================================ */

      /* Violet accent (brand). Tuned for AA contrast on light surfaces. */
      --accent: #5b54e0;
      --accent-strong: #4a44cc;
      --accent-soft: #eceafb;              /* opaque tinted fill for chips/icons */
      --accent-border: #d4d0f5;            /* accent hairline on light */

      /* Status colours — legible text/border variants on light surfaces. */
      --up: #0a7d4f;   --up-surface: #e7f6ee;  --up-border: #b6e2ca;
      --warn: #9a6207; --warn-surface: #fdf3e2; --warn-border: #f2dcae;
      --down: #c62828; --down-surface: #fdeceb; --down-border: #f3c3c0;

      /* Base + solid, opaque elevation surfaces (no muddy translucency). */
      --bg: #f4f5fa;                       /* soft cool off-white base */
      --bg-2: #eceef6;                     /* slightly deeper base for depth */
      --surface-1: #ffffff;                /* subtle raised panel (waterfall, tiles) */
      --surface-2: #f0f1f8;                /* recessed track / hover fill */
      --surface-hover: #e9ebf5;            /* interactive hover */
      --surface-card: #ffffff;             /* elevated card */
      --surface-footer: #eef0f7;           /* footer band, just below body */
      --border: #e2e4ee;                   /* standard hairline */
      --border-soft: #eaecf3;              /* faint divider */
      --text: #1b1e33;                     /* primary dark ink */
      --muted: #5c6280;                    /* secondary label grey (AA on white) */
      --muted-2: #7b8199;                  /* tertiary label grey */

      /* Header/navbar — translucent light blur. */
      --header-bg: rgba(244, 245, 250, .8);
      --header-border: #e4e6f0;

      /* Soft, diffuse light-mode shadows (cool indigo cast). */
      --shadow: 0 8px 24px -12px rgba(27, 30, 51, .16);
      --shadow-card: 0 18px 44px -24px rgba(27, 30, 51, .22), 0 2px 6px -3px rgba(27, 30, 51, .08);
      --radius: 16px;
      --container: 60rem;

      --font-body: "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      --font-display: "Space Grotesk", "Inter", ui-sans-serif, system-ui, sans-serif;
      --font-mono: ui-monospace, "SF Mono", "JetBrains Mono", "Cascadia Code", Menlo, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    html { color-scheme: light; scroll-behavior: smooth; }
    body {
      margin: 0; min-height: 100vh; color: var(--text);
      font-family: var(--font-body); line-height: 1.55;
      font-feature-settings: "cv11", "ss01";
      -webkit-font-smoothing: antialiased;
      display: flex; flex-direction: column;
      background: var(--bg);
    }
    /* Ambient depth: soft tinted corner washes + a very faint grain, fixed behind content. */
    body::before {
      content: ""; position: fixed; inset: 0; z-index: -2; pointer-events: none;
      background:
        radial-gradient(62rem 44rem at 8% -10%, rgba(91, 84, 224, .1), transparent 58%),
        radial-gradient(50rem 38rem at 104% 4%, rgba(16, 185, 129, .07), transparent 55%),
        radial-gradient(70rem 50rem at 50% 116%, rgba(91, 84, 224, .07), transparent 60%),
        linear-gradient(180deg, var(--bg), var(--bg-2));
    }
    body::after {
      content: ""; position: fixed; inset: 0; z-index: -1; pointer-events: none; opacity: .35;
      background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.8' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='.025'/%3E%3C/svg%3E");
    }
    .container { width: 100%; max-width: var(--container); margin: 0 auto;
      padding-left: clamp(1.1rem, 4vw, 2rem); padding-right: clamp(1.1rem, 4vw, 2rem); }

    /* --- Navbar (sticky, translucent) --- */
    .site-header {
      position: sticky; top: 0; z-index: 50;
      background: var(--header-bg); border-bottom: 1px solid var(--header-border);
      backdrop-filter: blur(14px) saturate(140%);
      -webkit-backdrop-filter: blur(14px) saturate(140%);
    }
    .nav { display: flex; align-items: center; justify-content: space-between; height: 4rem; }
    .brand { display: flex; align-items: center; gap: .65rem; text-decoration: none; color: inherit; }
    .brand .logo {
      width: 2.1rem; height: 2.1rem; border-radius: 10px; flex: none;
      display: grid; place-items: center;
      background: linear-gradient(145deg, var(--accent), var(--accent-strong));
      box-shadow: 0 6px 18px -6px var(--accent-soft), inset 0 1px 0 rgba(255,255,255,.25);
    }
    .brand .logo svg { width: 1.2rem; height: 1.2rem; }
    .brand .name { font-family: var(--font-display); font-weight: 600; font-size: 1.02rem;
      letter-spacing: -.01em; }
    .nav-links { display: flex; align-items: center; gap: .3rem; }
    .nav-links a {
      display: inline-flex; align-items: center; gap: .4rem; padding: .45rem .75rem;
      color: var(--muted); text-decoration: none; font-size: .9rem; border-radius: 8px;
      transition: color .15s, background .15s;
    }
    .nav-links a:hover { color: var(--text); background: var(--surface-1); }
    .nav-links a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .nav-links a svg { width: 1.05rem; height: 1.05rem; }
    .nav-toggle { display: none; background: none; border: 1px solid var(--border);
      border-radius: 9px; padding: .45rem; color: var(--text); cursor: pointer; }
    .nav-toggle svg { width: 1.3rem; height: 1.3rem; display: block; }

    /* --- Hero --- */
    .hero { padding: clamp(2.6rem, 7vw, 4.5rem) 0 clamp(1.6rem, 3vw, 2.4rem); text-align: center; }
    .eyebrow {
      display: inline-flex; align-items: center; gap: .45rem; margin-bottom: 1.1rem;
      padding: .32rem .8rem; border-radius: 999px; font-size: .78rem; color: var(--accent);
      background: var(--accent-soft); border: 1px solid var(--accent-border);
    }
    .eyebrow .live { width: .5rem; height: .5rem; border-radius: 50%; background: var(--up);
      box-shadow: 0 0 8px 1px var(--up-glow); animation: pulse 1.6s ease-in-out infinite; }
    h1 {
      margin: 0 auto; max-width: 20ch; font-family: var(--font-display); font-weight: 700;
      font-size: clamp(2.1rem, 6vw, 3.4rem); line-height: 1.05; letter-spacing: -.03em;
      background: linear-gradient(150deg, #1a1d33 25%, var(--accent-strong));
      -webkit-background-clip: text; background-clip: text; color: transparent;
    }
    .sub { color: var(--muted); margin: 1rem auto 1.6rem; font-size: clamp(1rem, 2.5vw, 1.15rem);
      max-width: 40ch; }
    .feature-badges { display: flex; flex-wrap: wrap; justify-content: center; gap: .5rem;
      margin-bottom: 2rem; }
    .feature-badges .fb {
      display: inline-flex; align-items: center; gap: .4rem; padding: .35rem .7rem;
      font-size: .8rem; color: var(--muted); background: var(--surface-1);
      border: 1px solid var(--border-soft); border-radius: 999px;
    }
    .feature-badges .fb svg { width: .9rem; height: .9rem; color: var(--accent); }
    .hero-form { max-width: 40rem; margin: 0 auto; }

    /* --- Search form --- */
    form { display: flex; gap: .6rem; margin-bottom: .7rem; }
    .field { position: relative; flex: 1; display: flex; align-items: center; }
    .field .icon {
      position: absolute; left: 1rem; width: 1.15rem; height: 1.15rem;
      color: var(--muted-2); pointer-events: none;
    }
    input[type=text] {
      width: 100%; padding: .95rem 1rem .95rem 2.85rem; font-size: 1.02rem;
      color: var(--text); font-family: inherit;
      background: var(--surface-2); border: 1px solid var(--border);
      border-radius: 12px; transition: border-color .18s, box-shadow .18s, background .18s;
    }
    input[type=text]::placeholder { color: var(--muted-2); }
    input[type=text]:hover { background: var(--surface-hover); }
    input[type=text]:focus-visible {
      outline: none; border-color: var(--accent);
      box-shadow: 0 0 0 4px var(--accent-soft);
      background: var(--surface-hover);
    }
    input.invalid { border-color: var(--down); box-shadow: 0 0 0 4px var(--down-glow); }
    button.go {
      display: inline-flex; align-items: center; justify-content: center; gap: .5rem;
      min-width: 7.5rem; padding: .95rem 1.5rem; font-size: 1rem; font-weight: 600;
      font-family: inherit; cursor: pointer; color: #fff; white-space: nowrap;
      border: 0; border-radius: 12px;
      background: linear-gradient(145deg, var(--accent), var(--accent-strong));
      box-shadow: 0 10px 24px -10px rgba(74,88,224,.5), inset 0 1px 0 rgba(255,255,255,.25);
      transition: transform .12s, box-shadow .18s, opacity .18s;
    }
    button.go:hover:not(:disabled) { transform: translateY(-1px);
      box-shadow: 0 12px 28px -10px var(--accent-soft), inset 0 1px 0 rgba(255,255,255,.3); }
    button.go:active:not(:disabled) { transform: translateY(0); }
    button.go:disabled { opacity: .7; cursor: default; }
    button.go:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .validation { min-height: 1.1rem; margin: .6rem 0 0; font-size: .82rem; color: var(--down);
      text-align: center; }
    .hint { font-size: .84rem; color: var(--muted); margin: .9rem 0 0; text-align: center; }
    .hint .chip {
      display: inline-block; margin: 0 .15rem; padding: .2rem .6rem; cursor: pointer;
      font-family: var(--font-mono); font-size: .78rem; color: var(--muted);
      background: var(--surface-1); border: 1px solid var(--border-soft); border-radius: 7px;
      transition: color .15s, border-color .15s, background .15s;
    }
    .hint .chip:hover { color: var(--text); border-color: var(--accent); background: var(--accent-soft); }

    /* --- Results region spacing --- */
    .results { padding-top: clamp(1.5rem, 4vw, 2.5rem); }

    /* --- Result card --- */
    .card {
      position: relative; border: 1px solid var(--border); border-radius: var(--radius);
      padding: clamp(1.2rem, 3vw, 1.7rem);
      background: var(--surface-card);
      box-shadow: var(--shadow-card);
    }
    .anim-in { animation: cardIn .45s cubic-bezier(.2, .7, .2, 1) both; }

    /* --- Status badge (dominant) --- */
    .status-row { display: flex; align-items: center; gap: 1rem; flex-wrap: wrap; margin-bottom: 1.1rem; }
    .badge {
      display: inline-flex; align-items: center; gap: .5rem;
      padding: .5rem .95rem; border-radius: 999px; font-weight: 700; font-size: .92rem;
      letter-spacing: .03em; border: 1px solid transparent;
    }
    .badge .bdot { width: .6rem; height: .6rem; border-radius: 50%; background: currentColor; }
    .badge svg { width: 1.05rem; height: 1.05rem; }
    .badge.UP { color: var(--up); background: var(--up-surface);
      border-color: var(--up-border); box-shadow: 0 0 0 4px var(--up-glow); }
    .badge.WARNING { color: var(--warn); background: var(--warn-surface);
      border-color: var(--warn-border); box-shadow: 0 0 0 4px var(--warn-glow); }
    .badge.DOWN { color: var(--down); background: var(--down-surface);
      border-color: var(--down-border); box-shadow: 0 0 0 4px var(--down-glow); }
    .status-text { min-width: 0; }
    .status-text .summary { font-weight: 600; font-size: 1.02rem; }
    .status-text .u {
      display: block; color: var(--muted); font-size: .85rem; font-family: var(--font-mono);
      word-break: break-all; margin-top: .1rem;
    }

    /* --- Downtime / uptime line --- */
    .downtime {
      display: flex; align-items: center; gap: .6rem; margin: 0 0 1.2rem;
      padding: .75rem 1rem; border-radius: 12px;
      background: var(--down-surface); border: 1px solid var(--down-border);
    }
    .downtime .dot { width: .6rem; height: .6rem; border-radius: 50%; background: var(--down);
      box-shadow: 0 0 10px 1px var(--down-glow); animation: pulse 1.5s ease-in-out infinite; flex: none; }
    .downtime .label { color: var(--down); font-weight: 700; font-variant-numeric: tabular-nums; }
    .downtime .since { color: var(--muted); font-size: .82rem; margin-left: auto; text-align: right; }
    .uptime { display: flex; align-items: center; gap: .5rem; color: var(--muted);
      font-size: .86rem; margin: 0 0 1.2rem; }
    .uptime .ok { display: inline-flex; align-items: center; gap: .4rem; color: var(--up); font-weight: 600; }
    .uptime .ok .dot { width: .5rem; height: .5rem; border-radius: 50%; background: var(--up);
      box-shadow: 0 0 8px 1px var(--up-glow); }

    /* --- Timing waterfall --- */
    .waterfall { margin: 0 0 1.3rem; padding: 1rem 1.1rem; border-radius: 12px;
      background: var(--surface-2); border: 1px solid var(--border); }
    .waterfall .wf-title { font-size: .72rem; text-transform: uppercase; letter-spacing: .08em;
      color: var(--muted-2); margin-bottom: .75rem; }
    .wf-row { display: grid; grid-template-columns: 6.5rem 1fr 3.6rem; align-items: center;
      gap: .6rem; margin-bottom: .5rem; }
    .wf-row:last-child { margin-bottom: 0; }
    .wf-row .wf-k { font-size: .8rem; color: var(--muted); }
    .wf-track { position: relative; height: .55rem; border-radius: 999px; background: #e0e2ee;
      overflow: hidden; }
    .wf-bar { position: absolute; top: 0; bottom: 0; border-radius: 999px;
      transform-origin: left center; animation: barIn .5s cubic-bezier(.2,.7,.2,1) both; }
    /* Latency colour-coding, tuned for contrast on the light track. */
    .wf-bar.g { background: linear-gradient(90deg, #12a566, #0a7d4f); }
    .wf-bar.a { background: linear-gradient(90deg, #d68407, #b26a00); }
    .wf-bar.r { background: linear-gradient(90deg, #e23b3b, #c62828); }
    .wf-bar.accent { background: linear-gradient(90deg, var(--accent), var(--accent-strong)); }
    .wf-row .wf-v { font-size: .82rem; text-align: right; font-variant-numeric: tabular-nums;
      font-family: var(--font-mono); color: var(--text); }
    .wf-row .wf-v.na { color: var(--muted-2); }

    /* --- Metric tiles --- */
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(9.5rem, 1fr)); gap: .7rem; }
    .metric {
      position: relative; padding: .9rem 1rem; border-radius: 13px;
      background: var(--surface-2); border: 1px solid var(--border);
      transition: transform .16s ease, box-shadow .2s ease, border-color .2s ease, background .2s ease;
    }
    .metric:hover { transform: translateY(-3px); background: #fff;
      border-color: var(--accent-border); box-shadow: 0 12px 26px -16px rgba(27,30,51,.35); }
    .metric .k { font-size: .7rem; color: var(--muted-2); text-transform: uppercase;
      letter-spacing: .06em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    /* Values stay on one line; long values (IPs) shrink to fit and scroll if needed. */
    .metric .v { margin-top: .3rem; font-size: clamp(1.05rem, 2.4vw, 1.35rem); font-weight: 650;
      line-height: 1.15; white-space: nowrap; overflow-x: auto; overflow-y: hidden;
      font-variant-numeric: tabular-nums; scrollbar-width: none; }
    .metric .v::-webkit-scrollbar { display: none; }
    .metric .unit { font-size: .78rem; font-weight: 500; color: var(--muted); margin-left: .18rem;
      font-variant-numeric: normal; }
    .metric .v.na { color: var(--muted-2); }
    .metric .v.good { color: var(--up); } .metric .v.mid { color: var(--warn); }
    .metric .v.bad { color: var(--down); }

    /* --- Error alert --- */
    .alert { display: flex; gap: .75rem; align-items: flex-start; margin: 1.2rem 0 0;
      padding: .85rem 1rem; border-radius: 12px;
      background: var(--down-surface); border: 1px solid var(--down-border); }
    .alert svg { width: 1.2rem; height: 1.2rem; color: var(--down); flex: none; margin-top: .1rem; }
    .alert .at { font-weight: 650; color: var(--down); }
    .alert .ad { color: var(--muted); font-size: .88rem; }
    .alert .ad code { font-family: var(--font-mono); font-size: .82rem; color: var(--muted); }

    /* --- Raw JSON disclosure --- */
    .raw { margin-top: 1.2rem; border: 1px solid var(--border); border-radius: 12px;
      overflow: hidden; background: var(--surface-2); }
    .raw summary { list-style: none; cursor: pointer; padding: .75rem 1rem;
      display: flex; align-items: center; gap: .5rem; font-size: .86rem; color: var(--muted);
      user-select: none; transition: background .15s; }
    .raw summary::-webkit-details-marker { display: none; }
    .raw summary:hover { background: var(--surface-2); color: var(--text); }
    .raw summary .chev { width: 1rem; height: 1rem; transition: transform .2s; }
    .raw[open] summary .chev { transform: rotate(90deg); }
    .raw summary .copy { margin-left: auto; display: inline-flex; align-items: center; gap: .35rem;
      padding: .28rem .6rem; font-size: .76rem; color: var(--muted); background: var(--surface-2);
      border: 1px solid var(--border-soft); border-radius: 7px; cursor: pointer; }
    .raw summary .copy:hover { color: var(--text); border-color: var(--accent); }
    .raw summary .copy svg { width: .85rem; height: .85rem; }
    .raw pre { margin: 0; max-height: 22rem; overflow: auto; padding: 1rem;
      font-family: var(--font-mono); font-size: .8rem; line-height: 1.5;
      border-top: 1px solid var(--border-soft); }
    .raw .tok-key { color: var(--accent); } .raw .tok-str { color: #0f7a52; }
    .raw .tok-num { color: #b26a00; } .raw .tok-bool { color: #8b3fd6; }
    .raw .tok-null { color: var(--muted-2); }

    /* --- Skeleton loading --- */
    .sk { border-radius: 8px;
      background: linear-gradient(100deg, var(--surface-2) 30%, var(--surface-hover) 50%, var(--surface-2) 70%);
      background-size: 200% 100%; animation: shimmer 1.3s ease-in-out infinite; }
    .sk-badge { width: 7rem; height: 2rem; border-radius: 999px; }
    .sk-line { height: .9rem; }
    .sk-tile { height: 4.4rem; border-radius: 13px; }
    .btn-spin { width: 1.05rem; height: 1.05rem; border: 2px solid rgba(255,255,255,.4);
      border-top-color: #fff; border-radius: 50%; animation: spin .65s linear infinite; }

    /* --- Restored/cached banner --- */
    .restored-tag {
      display: inline-flex; align-items: center; gap: .4rem; margin-bottom: .9rem;
      padding: .35rem .7rem; border-radius: 999px; font-size: .78rem; color: var(--muted);
      background: var(--surface-1); border: 1px solid var(--border-soft);
    }
    .restored-tag .r-dot { width: .5rem; height: .5rem; border-radius: 50%; background: var(--muted-2); flex: none; }
    .restored-tag.checking .r-dot { background: var(--accent);
      box-shadow: 0 0 8px 1px var(--accent-soft); animation: pulse 1.3s ease-in-out infinite; }
    .restored-tag .r-spin { width: .75rem; height: .75rem; border: 2px solid var(--border);
      border-top-color: var(--accent); border-radius: 50%; animation: spin .7s linear infinite; }

    /* --- Recent history --- */
    .history { margin: 1.6rem 0 0; }
    .history .h-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: .6rem; }
    .history .h-title { font-size: .72rem; text-transform: uppercase; letter-spacing: .08em; color: var(--muted-2); }
    .history .h-clear { font-size: .76rem; color: var(--muted-2); background: none; border: 0; cursor: pointer;
      padding: .2rem .4rem; border-radius: 6px; font-family: inherit; }
    .history .h-clear:hover { color: var(--text); }
    .history .h-clear:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
    .h-list { display: flex; flex-wrap: wrap; gap: .5rem; }
    .h-item { display: inline-flex; align-items: center; gap: .5rem; padding: .4rem .7rem;
      border-radius: 10px; background: var(--surface-1); border: 1px solid var(--border-soft);
      cursor: pointer; font-size: .82rem; color: var(--text); font-family: inherit;
      transition: border-color .15s, background .15s, transform .12s; }
    .h-item:hover { border-color: var(--accent); background: var(--surface-2); transform: translateY(-1px); }
    .h-item:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
    .h-item .h-status { width: .55rem; height: .55rem; border-radius: 50%; flex: none; }
    .h-item .h-status.UP { background: var(--up); box-shadow: 0 0 6px var(--up-glow); }
    .h-item .h-status.WARNING { background: var(--warn); box-shadow: 0 0 6px var(--warn-glow); }
    .h-item .h-status.DOWN { background: var(--down); box-shadow: 0 0 6px var(--down-glow); }
    .h-item .h-url { max-width: 16rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      font-family: var(--font-mono); font-size: .78rem; }

    /* --- How it works --- */
    .how { padding: clamp(3rem, 8vw, 5rem) 0 clamp(1.5rem, 4vw, 2.5rem); }
    .section-head { text-align: center; margin-bottom: 2rem; }
    .section-head h2 { font-family: var(--font-display); font-weight: 650; letter-spacing: -.02em;
      font-size: clamp(1.4rem, 4vw, 1.9rem); margin: 0 0 .5rem; }
    .section-head p { color: var(--muted); margin: 0; }
    .steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: 1rem; }
    .step {
      position: relative; padding: 1.3rem; border-radius: 14px;
      background: var(--surface-1); border: 1px solid var(--border); box-shadow: var(--shadow);
      transition: transform .18s, border-color .2s, box-shadow .2s;
    }
    .step:hover { transform: translateY(-3px); border-color: var(--accent-border);
      box-shadow: 0 16px 34px -20px rgba(27,30,51,.3); }
    .step .step-ico { width: 2.5rem; height: 2.5rem; border-radius: 11px; display: grid; place-items: center;
      margin-bottom: .9rem; background: var(--accent-soft); color: var(--accent); border: 1px solid var(--accent-border); }
    .step .step-ico svg { width: 1.3rem; height: 1.3rem; }
    .step .step-n { position: absolute; top: 1.1rem; right: 1.2rem; font-family: var(--font-mono);
      font-size: .8rem; color: var(--muted-2); }
    .step h3 { margin: 0 0 .35rem; font-size: 1rem; font-weight: 620; }
    .step p { margin: 0; font-size: .87rem; color: var(--muted); line-height: 1.5; }

    /* --- Footer --- */
    .site-footer { margin-top: auto; border-top: 1px solid var(--border);
      background: var(--surface-footer); }
    .footer-inner { display: flex; flex-wrap: wrap; gap: 1.5rem 2rem; justify-content: space-between;
      padding: 2.5rem 0 1.4rem; }
    .footer-brand { max-width: 22rem; }
    .footer-brand .fb-title { display: flex; align-items: center; gap: .55rem; font-family: var(--font-display);
      font-weight: 600; margin-bottom: .5rem; }
    .footer-brand .fb-title .logo { width: 1.7rem; height: 1.7rem; border-radius: 8px; }
    .footer-brand .fb-title .logo svg { width: 1rem; height: 1rem; }
    .footer-brand p { margin: 0; color: var(--muted); font-size: .86rem; line-height: 1.55; }
    .footer-bottom { border-top: 1px solid var(--border-soft); padding: 1.2rem 0 2rem;
      display: flex; flex-wrap: wrap; gap: .5rem 1rem; justify-content: space-between;
      color: var(--muted-2); font-size: .8rem; }
    .footer-bottom code { font-family: var(--font-mono); color: var(--muted); }

    /* --- Animations --- */
    @keyframes cardIn { from { opacity: 0; transform: translateY(14px) scale(.99); } to { opacity: 1; transform: none; } }
    @keyframes tileIn { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
    @keyframes barIn { from { transform: scaleX(0); } to { transform: scaleX(1); } }
    @keyframes shimmer { to { background-position: -200% 0; } }
    @keyframes spin { to { transform: rotate(360deg); } }
    @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: .3; } }

    @media (max-width: 40rem) {
      .nav-links { position: fixed; inset: 4rem 0 auto 0; flex-direction: column; align-items: stretch;
        gap: 0; padding: .5rem 1.1rem 1rem; background: var(--header-bg);
        backdrop-filter: blur(14px); border-bottom: 1px solid var(--header-border);
        transform: translateY(-120%); transition: transform .25s ease; }
      .nav-links.open { transform: translateY(0); }
      .nav-links a { padding: .7rem .5rem; font-size: 1rem; }
      .nav-toggle { display: inline-flex; }
    }
    @media (max-width: 32rem) {
      form { flex-direction: column; }
      button.go { width: 100%; }
      .grid { grid-template-columns: 1fr 1fr; }
      .footer-inner { flex-direction: column; }
    }
    @media (prefers-reduced-motion: reduce) {
      html { scroll-behavior: auto; }
      *, *::before, *::after { animation-duration: .001ms !important; animation-iteration-count: 1 !important;
        transition-duration: .001ms !important; }
      .metric:hover, button.go:hover:not(:disabled), .step:hover, .h-item:hover { transform: none; }
    }
  </style>
</head>
<body>
  <header class="site-header">
    <div class="container nav">
      <a class="brand" href="/" aria-label="Website Status Checker home">
        <span class="logo" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2"
               stroke-linecap="round" stroke-linejoin="round">
            <path d="M22 12h-4l-3 9L9 3l-3 9H2"/>
          </svg>
        </span>
        <span class="name">StatusCheck</span>
      </a>
      <button class="nav-toggle" id="navToggle" aria-label="Toggle navigation" aria-expanded="false" aria-controls="navLinks">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg>
      </button>
      <nav class="nav-links" id="navLinks" aria-label="Primary">
        <a href="#how">How it works</a>
      </nav>
    </div>
  </header>

  <main>
    <section class="hero container">
      <span class="eyebrow"><span class="live" aria-hidden="true"></span>Real-time uptime &amp; latency checks</span>
      <h1>Is that website down?</h1>
      <p class="sub">Run a multi-step DNS &rarr; TCP &rarr; SSL &rarr; HTTP probe and know in seconds whether a site is online, degraded, or offline.</p>
      <div class="feature-badges">
        <span class="fb"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8Z"/></svg>Real-time</span>
        <span class="fb"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7V5a2 2 0 0 1 2-2h2M4 17v2a2 2 0 0 0 2 2h2m8-18h2a2 2 0 0 1 2 2v2m0 10v2a2 2 0 0 1-2 2h-2"/></svg>DNS &rarr; TCP &rarr; SSL &rarr; HTTP</span>
        <span class="fb"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8v4l3 3m6-3a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z"/></svg>Uptime tracking</span>
      </div>

      <div class="hero-form">

    <form id="f" novalidate>
      <label class="field">
        <span class="sr-only" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">Website URL</span>
        <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
             stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 0 20a15.3 15.3 0 0 1 0-20"/>
        </svg>
        <input id="url" type="text" inputmode="url" placeholder="e.g. google.com" autocomplete="off"
               autocapitalize="off" spellcheck="false" autofocus
               aria-label="Website URL to check" aria-describedby="validation" />
      </label>
      <button id="go" class="go" type="submit">
        <span id="go-label">Check status</span>
      </button>
    </form>
    <p class="validation" id="validation" role="status" aria-live="polite"></p>

        <p class="hint">Try:
          <span class="chip" data-url="google.com">google.com</span>
          <span class="chip" data-url="https://github.com">https://github.com</span>
          <span class="chip" data-url="example.com">example.com</span>
        </p>
      </div><!-- /.hero-form -->
    </section>

    <section class="results container">
      <div id="out" aria-live="polite"></div>
      <div id="history" class="history" hidden></div>
    </section>

    <section class="how container" id="how">
      <div class="section-head">
        <h2>How the check works</h2>
        <p>Every result runs through four independent validation stages &mdash; not a single ping.</p>
      </div>
      <div class="steps">
        <div class="step">
          <span class="step-n">01</span>
          <span class="step-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20"/></svg></span>
          <h3>DNS Resolution</h3>
          <p>Resolves the domain to an IP address and measures lookup time, with IPv4/IPv6 support.</p>
        </div>
        <div class="step">
          <span class="step-n">02</span>
          <span class="step-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3v12M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 0v3a3 3 0 0 1-3 3H9"/></svg></span>
          <h3>TCP Connect</h3>
          <p>Opens a socket to ports 443 and 80 to confirm the server accepts connections, timing each.</p>
        </div>
        <div class="step">
          <span class="step-n">03</span>
          <span class="step-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></span>
          <h3>SSL Validation</h3>
          <p>Verifies the TLS certificate is trusted, matches the host, and reports days until expiry.</p>
        </div>
        <div class="step">
          <span class="step-n">04</span>
          <span class="step-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l3 8 4-16 3 8h4"/></svg></span>
          <h3>HTTP Request</h3>
          <p>Follows redirects, classifies the status code, and records TTFB and total response time.</p>
        </div>
      </div>
    </section>
  </main>

  <footer class="site-footer" id="api">
    <div class="container">
      <div class="footer-inner">
        <div class="footer-brand">
          <div class="fb-title">
            <span class="logo" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
            </span>
            StatusCheck
          </div>
          <p>A modern website status checker. Multi-step DNS, TCP, SSL and HTTP validation with real-time latency breakdown and downtime tracking.</p>
        </div>
      </div>
      <div class="footer-bottom">
        <span>&copy; <span id="year">2026</span> StatusCheck</span>
        <span>Powered by the <code>/check</code> API &middot; no tracking, no cookies.</span>
      </div>
    </div>
  </footer>

  <script>
    const form = document.getElementById('f');
    const input = document.getElementById('url');
    const button = document.getElementById('go');
    const goLabel = document.getElementById('go-label');
    const validation = document.getElementById('validation');
    const out = document.getElementById('out');
    const historyEl = document.getElementById('history');

    /* ---------- site chrome ---------- */
    // Current year in the footer.
    (function () { const y = document.getElementById('year'); if (y) y.textContent = String(new Date().getFullYear()); })();

    // Mobile nav toggle.
    (function () {
      const toggle = document.getElementById('navToggle');
      const links = document.getElementById('navLinks');
      if (!toggle || !links) return;
      toggle.addEventListener('click', () => {
        const open = links.classList.toggle('open');
        toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
      // Collapse the menu after choosing a link.
      links.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => {
        links.classList.remove('open'); toggle.setAttribute('aria-expanded', 'false');
      }));
    })();

    let tickTimer = null;

    /* ---------- persistence ----------
     * All persisted data lives under one versioned key. Reads are fully
     * guarded: any parse error, missing field, or schema mismatch discards the
     * data and falls back to a clean empty state. If localStorage is
     * unavailable (private mode / quota), we degrade to an in-memory mirror so
     * the app keeps working without persistence.
     */
    const STORAGE_KEY = 'wsc.state';
    const SCHEMA_VERSION = 1;
    const HISTORY_MAX = 8;

    // Detect a usable localStorage; otherwise use an in-memory shim.
    const storage = (() => {
      try {
        const t = '__wsc_probe__';
        window.localStorage.setItem(t, '1');
        window.localStorage.removeItem(t);
        return window.localStorage;
      } catch {
        let mem = {};
        return {
          getItem: (k) => (k in mem ? mem[k] : null),
          setItem: (k, v) => { mem[k] = String(v); },
          removeItem: (k) => { delete mem[k]; },
        };
      }
    })();

    /** Read and validate persisted state. Returns a clean object on any problem. */
    function loadState() {
      const empty = { version: SCHEMA_VERSION, last: null, history: [] };
      let raw;
      try { raw = storage.getItem(STORAGE_KEY); } catch { return empty; }
      if (!raw) return empty;
      let parsed;
      try { parsed = JSON.parse(raw); } catch { return empty; }
      // Discard anything that isn't the current schema shape.
      if (!parsed || typeof parsed !== 'object' || parsed.version !== SCHEMA_VERSION) {
        return empty;
      }
      const history = Array.isArray(parsed.history)
        ? parsed.history.filter((h) => h && typeof h.url === 'string' && typeof h.status === 'string')
        : [];
      const last = parsed.last && typeof parsed.last === 'object'
        && typeof parsed.last.url === 'string' && parsed.last.report && typeof parsed.last.report === 'object'
        ? parsed.last : null;
      return { version: SCHEMA_VERSION, last, history };
    }

    /** Persist state; swallow quota/serialization errors (in-memory stays authoritative). */
    function saveState(state) {
      try { storage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* ignore */ }
    }

    // recordCheck(url, report): set it as the "last" result and push it to the
    // front of the de-duplicated history (most recent first, capped).
    function recordCheck(url, report) {
      const state = loadState();
      const savedAt = new Date().toISOString();
      state.last = { url, savedAt, report };
      const entry = { url, status: report.status, savedAt };
      const rest = state.history.filter((h) => h.url !== url);
      state.history = [entry].concat(rest).slice(0, HISTORY_MAX);
      saveState(state);
      renderHistory(state.history);
    }

    /* ---------- helpers ---------- */
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
      ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

    /** Icons (inline SVG so nothing is fetched). */
    const ICON = {
      up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
      warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>',
      down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
      alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v4m0 4h.01"/></svg>',
      copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
      chev: '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>'
    };

    /** Human summary line next to the badge. */
    function summaryText(r) {
      if (r.status === 'UP') return 'Site is online and responding';
      if (r.status === 'WARNING') return 'Site is responding with errors';
      if (r.error) return r.error;
      return 'Site could not be reached';
    }

    /** Latency threshold class: green < 200ms, amber < 600ms, red beyond. */
    function latClass(v) {
      if (v === null || v === undefined) return 'na';
      if (v < 200) return 'good'; if (v < 600) return 'mid'; return 'bad';
    }
    /** Waterfall bar colour band matching the latency thresholds. */
    function latBand(v) {
      if (v === null || v === undefined) return 'accent';
      if (v < 200) return 'g'; if (v < 600) return 'a'; return 'r';
    }

    function formatDowntime(seconds) {
      if (seconds < 60) return 'less than a minute';
      const days = Math.floor(seconds / 86400);
      const hours = Math.floor((seconds % 86400) / 3600);
      const mins = Math.floor((seconds % 3600) / 60);
      const parts = [];
      if (days > 0) parts.push(days + (days === 1 ? ' day' : ' days'));
      if (hours > 0) parts.push(hours + ' h');
      if (mins > 0 && parts.length < 2) parts.push(mins + ' min');
      return parts.join(' ');
    }
    function formatTime(iso) { try { return new Date(iso).toLocaleString(); } catch { return iso; } }

    /** A metric tile. Values may be null -> em-dash placeholder. Latency-coloured when isLat. */
    function metric(k, value, unit, cls, delay) {
      const missing = value === null || value === undefined;
      const vClass = missing ? 'na' : (cls || '');
      const shown = missing ? '&mdash;' : esc(value);
      const unitHtml = (!missing && unit) ? '<span class="unit">' + esc(unit) + '</span>' : '';
      const style = ' style="animation:tileIn .4s cubic-bezier(.2,.7,.2,1) both;animation-delay:' + delay + 'ms"';
      return '<div class="metric"' + style + ' role="group" aria-label="' + esc(k) + '">' +
        '<div class="k">' + k + '</div><div class="v ' + vClass + '">' + shown + unitHtml + '</div></div>';
    }

    /** One waterfall row; width scales the value against the max timing. */
    function wfRow(k, v, max) {
      const na = v === null || v === undefined;
      const pct = na || max <= 0 ? 0 : Math.max(4, Math.round((v / max) * 100));
      const bar = na ? '' :
        '<span class="wf-bar ' + latBand(v) + '" style="width:' + pct + '%"></span>';
      const val = na ? '<span class="wf-v na">&mdash;</span>'
                     : '<span class="wf-v">' + esc(v) + ' ms</span>';
      return '<div class="wf-row"><span class="wf-k">' + k + '</span>' +
        '<span class="wf-track">' + bar + '</span>' + val + '</div>';
    }

    /** Naive but safe JSON syntax highlighter (operates on escaped text). */
    function highlightJson(obj) {
      const json = esc(JSON.stringify(obj, null, 2));
      return json.replace(
        /(&quot;(?:[^&]|&(?!quot;))*?&quot;)(\\s*:)?|\\b(true|false)\\b|\\bnull\\b|(-?\\d+(?:\\.\\d+)?)/g,
        (m, str, colon, bool, num) => {
          if (str !== undefined) return '<span class="' + (colon ? 'tok-key' : 'tok-str') + '">' + str + '</span>' + (colon || '');
          if (bool !== undefined) return '<span class="tok-bool">' + m + '</span>';
          if (num !== undefined) return '<span class="tok-num">' + m + '</span>';
          return '<span class="tok-null">null</span>';
        }
      );
    }

    // The counter always recomputes elapsed time from the backend downSince
    // timestamp (never a client start time), so it stays accurate across page
    // refreshes and long gaps. Negative deltas (clock skew) clamp to 0.
    function startTicker(downSince) {
      stopTicker();
      const el = document.getElementById('dt-count');
      if (!el) return;
      const startedMs = Date.parse(downSince);
      const update = () => {
        if (Number.isNaN(startedMs)) { el.textContent = 'Down'; return; }
        const secs = Math.max(0, Math.floor((Date.now() - startedMs) / 1000));
        // Sub-minute (including clock-skew-clamped 0) reads as "Just went down".
        el.textContent = secs < 60 ? 'Just went down' : 'Down for ' + formatDowntime(secs);
      };
      update();
      tickTimer = setInterval(update, 1000);
    }
    function stopTicker() { if (tickTimer !== null) { clearInterval(tickTimer); tickTimer = null; } }

    /* ---------- render ---------- */
    // render(r, opts): paint a result card. opts may carry
    //   { restored, checking, savedAt } to mark the card as a cached result
    //   (and, when checking, note that a fresh check is running in the banner).
    function render(r, opts) {
      opts = opts || {};
      const dt = r.downtime || {};
      const sslText = r.ssl && r.ssl.valid
        ? 'Valid'
        : (r.ssl && r.ssl.expires ? 'Invalid' : null);
      const sslUnit = r.ssl && r.ssl.valid && r.ssl.daysRemaining != null
        ? r.ssl.daysRemaining + 'd left' : '';
      const icon = r.status === 'UP' ? ICON.up : r.status === 'WARNING' ? ICON.warn : ICON.down;

      // Waterfall max across the phases present.
      const phases = [r.dnsLookup, r.tcpConnect, r.tlsHandshake, r.ttfb, r.responseTime]
        .filter((v) => v !== null && v !== undefined);
      const max = phases.length ? Math.max.apply(null, phases) : 0;

      let html = '<section class="card anim-in" aria-label="Status result for ' + esc(r.finalUrl || r.url) + '">';

      // Restored/cached banner: shown when re-painting a persisted result.
      if (opts.restored) {
        const when = opts.savedAt ? formatTime(opts.savedAt) : formatTime(r.checkedAt);
        if (opts.checking) {
          html += '<div class="restored-tag checking" role="status"><span class="r-spin" aria-hidden="true"></span>' +
            'Showing last result from ' + esc(when) + ' &mdash; checking again&hellip;</div>';
        } else {
          html += '<div class="restored-tag" role="status"><span class="r-dot" aria-hidden="true"></span>' +
            'Restored from ' + esc(when) + '</div>';
        }
      }

      // Status header.
      html += '<div class="status-row">' +
        '<span class="badge ' + esc(r.status) + '" role="status" aria-label="Status: ' + esc(r.status) + '">' +
          icon + esc(r.status) + '</span>' +
        '<span class="status-text"><span class="summary">' + esc(summaryText(r)) + '</span>' +
        '<span class="u">' + esc(r.finalUrl || r.url) + '</span></span></div>';

      // Downtime / uptime.
      if (r.status === 'DOWN' && dt.downSince) {
        html += '<div class="downtime"><span class="dot"></span>' +
          '<span class="label" id="dt-count">Down for &hellip;</span>' +
          '<span class="since">since ' + esc(formatTime(dt.downSince)) + '</span></div>';
      } else {
        html += '<div class="uptime"><span class="ok"><span class="dot"></span>Reachable</span>' +
          '&middot; last checked ' + esc(formatTime(r.checkedAt)) + '</div>';
      }

      // Waterfall.
      html += '<div class="waterfall" role="group" aria-label="Timing breakdown"><div class="wf-title">Timing waterfall</div>' +
        wfRow('DNS', r.dnsLookup, max) +
        wfRow('TCP Connect', r.tcpConnect, max) +
        wfRow('TLS Handshake', r.tlsHandshake, max) +
        wfRow('TTFB', r.ttfb, max) +
        wfRow('Total', r.responseTime, max) +
        '</div>';

      // Metric tiles.
      html += '<div class="grid">';
      let d = 0; const step = 40;
      html += metric('HTTP Status', r.httpStatus, '', '', d); d += step;
      html += metric('IP Address', r.dns && r.dns.ip ? r.dns.ip : null, '', '', d); d += step;
      html += metric('SSL', sslText, sslUnit,
        r.ssl && r.ssl.valid ? 'good' : (sslText ? 'bad' : ''), d); d += step;
      html += metric('Redirects', r.redirects, '', '', d); d += step;
      html += metric('DNS Lookup', r.dnsLookup, 'ms', latClass(r.dnsLookup), d); d += step;
      html += metric('TCP Connect', r.tcpConnect, 'ms', latClass(r.tcpConnect), d); d += step;
      html += metric('TLS Handshake', r.tlsHandshake, 'ms', latClass(r.tlsHandshake), d); d += step;
      html += metric('TTFB', r.ttfb, 'ms', latClass(r.ttfb), d); d += step;
      html += metric('Total Time', r.responseTime, 'ms', latClass(r.responseTime), d);
      html += '</div>';

      // Error alert.
      if (r.error) {
        html += '<div class="alert" role="alert">' + ICON.alert +
          '<div><div class="at">' + esc(r.error) + '</div>' +
          '<div class="ad">Error code: <code>' + esc(r.errorCode || 'UNKNOWN') + '</code></div></div></div>';
      }

      // Raw JSON.
      html += '<details class="raw"><summary>' + ICON.chev +
        'Raw JSON<button type="button" class="copy" id="copyBtn" aria-label="Copy raw JSON">' +
        ICON.copy + '<span id="copyText">Copy</span></button></summary>' +
        '<pre><code>' + highlightJson(r) + '</code></pre></details>';

      html += '</section>';
      out.innerHTML = html;

      // Wire the copy button (stop the click from toggling the <details>).
      const copyBtn = document.getElementById('copyBtn');
      if (copyBtn) {
        copyBtn.addEventListener('click', async (ev) => {
          ev.preventDefault(); ev.stopPropagation();
          try {
            await navigator.clipboard.writeText(JSON.stringify(r, null, 2));
            document.getElementById('copyText').textContent = 'Copied';
            setTimeout(() => { const t = document.getElementById('copyText'); if (t) t.textContent = 'Copy'; }, 1600);
          } catch { document.getElementById('copyText').textContent = 'Press Ctrl+C'; }
        });
      }

      if (r.status === 'DOWN' && dt.downSince) startTicker(dt.downSince);
    }

    /** Skeleton shown while a check is in flight. */
    function skeleton(url) {
      let tiles = '';
      for (let i = 0; i < 9; i++) tiles += '<div class="sk sk-tile"></div>';
      out.innerHTML = '<section class="card anim-in" aria-busy="true" aria-label="Checking ' + esc(url) + '">' +
        '<div class="status-row"><span class="sk sk-badge"></span>' +
        '<span class="status-text" style="flex:1"><span class="sk sk-line" style="display:block;width:60%"></span>' +
        '<span class="sk sk-line" style="display:block;width:40%;margin-top:.5rem"></span></span></div>' +
        '<div class="grid" style="margin-top:1.2rem">' + tiles + '</div></section>';
    }

    /* ---------- history ---------- */
    /** Paint the recent-sites list; hides itself when empty. */
    function renderHistory(list) {
      if (!Array.isArray(list) || list.length === 0) {
        historyEl.hidden = true; historyEl.innerHTML = ''; return;
      }
      const items = list.map((h) =>
        '<button type="button" class="h-item" data-url="' + esc(h.url) + '" ' +
        'aria-label="Re-check ' + esc(h.url) + ' (last ' + esc(h.status) + ')">' +
        '<span class="h-status ' + esc(h.status) + '" aria-hidden="true"></span>' +
        '<span class="h-url">' + esc(h.url) + '</span></button>'
      ).join('');
      historyEl.innerHTML =
        '<div class="h-head"><span class="h-title">Recent checks</span>' +
        '<button type="button" class="h-clear" id="histClear">Clear</button></div>' +
        '<div class="h-list">' + items + '</div>';
      historyEl.hidden = false;

      historyEl.querySelectorAll('.h-item').forEach((el) => {
        el.addEventListener('click', () => { input.value = el.dataset.url; form.requestSubmit(); });
      });
      const clear = document.getElementById('histClear');
      if (clear) clear.addEventListener('click', clearHistory);
    }

    /** Wipe history (keeps the last-result card) and re-render the empty list. */
    function clearHistory() {
      const state = loadState();
      state.history = [];
      saveState(state);
      renderHistory([]);
    }

    /* ---------- validation ---------- */
    function validate(value) {
      const v = value.trim();
      if (!v) return 'Enter a URL or domain.';
      // Accept bare domains and full URLs; reject obvious garbage.
      const stripped = v.replace(/^https?:\\/\\//i, '');
      if (/\\s/.test(stripped)) return 'URLs cannot contain spaces.';
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+/i.test(stripped)
          && stripped !== 'localhost' && !stripped.startsWith('localhost')) {
        return 'That does not look like a valid domain.';
      }
      return '';
    }
    input.addEventListener('input', () => {
      if (input.classList.contains('invalid')) {
        const msg = validate(input.value);
        if (!msg) { input.classList.remove('invalid'); validation.textContent = ''; }
      }
    });
    document.querySelectorAll('.chip').forEach((chip) => {
      chip.addEventListener('click', () => { input.value = chip.dataset.url; form.requestSubmit(); });
    });

    /* ---------- submit ---------- */
    let inFlight = false;

    /** Toggle the button's checking state (spinner + disabled). */
    function setChecking(on) {
      button.disabled = on;
      goLabel.textContent = on ? 'Checking' : 'Check status';
      if (on) {
        button.insertAdjacentHTML('afterbegin', '<span class="btn-spin" id="btnSpin" aria-hidden="true"></span>');
      } else {
        const s = document.getElementById('btnSpin'); if (s) s.remove();
      }
    }

    // runCheck(url, opts): fetch the API and render.
    //   opts.silent  — skip the skeleton and, on failure, keep the cached card
    //                  visible (used by the restore flow's background refresh).
    //   opts.cached  — the cached report to fall back to on a silent failure,
    //                  so its downtime ticker can resume.
    async function runCheck(url, opts) {
      opts = opts || {};
      if (inFlight) return;
      stopTicker();
      inFlight = true;
      setChecking(true);
      if (!opts.silent) skeleton(url);
      try {
        const resp = await fetch('/check?url=' + encodeURIComponent(url));
        const data = await resp.json();
        if (!resp.ok) {
          out.innerHTML = '<section class="card anim-in"><div class="alert" role="alert">' + ICON.alert +
            '<div><div class="at">Request rejected</div><div class="ad">' +
            esc(data.error || 'Request failed') + '</div></div></div></section>';
        } else {
          render(data);            // live card, no restored banner
          recordCheck(url, data);  // persist last result + history
        }
      } catch (err) {
        // On a background (restore) failure, keep the cached card rather than
        // replacing it with an error, so the user still sees the last result.
        if (!opts.silent) {
          out.innerHTML = '<section class="card anim-in"><div class="alert" role="alert">' + ICON.alert +
            '<div><div class="at">Could not reach the API</div><div class="ad">' +
            esc(err && err.message ? err.message : String(err)) + '</div></div></div></section>';
        } else {
          // Drop the "checking again…" banner back to a plain restored tag and
          // resume the downtime ticker for the cached result if it was DOWN.
          const tag = document.querySelector('.restored-tag.checking');
          if (tag) {
            tag.classList.remove('checking');
            tag.innerHTML = '<span class="r-dot" aria-hidden="true"></span>Restored (offline)';
          }
          const cached = opts.cached;
          if (cached && cached.status === 'DOWN' && cached.downtime && cached.downtime.downSince) {
            startTicker(cached.downtime.downSince);
          }
        }
      } finally {
        inFlight = false;
        setChecking(false);
      }
    }

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const url = input.value.trim();
      const msg = validate(url);
      if (msg) {
        input.classList.add('invalid'); validation.textContent = msg; input.focus();
        return;
      }
      input.classList.remove('invalid'); validation.textContent = '';
      runCheck(url);
    });

    /* ---------- restore flow (on load) ----------
     * 1. Read persisted state (guarded). Paint history.
     * 2. If a last result exists, restore the URL + card tagged as cached, and
     *    resume the downtime counter from downSince.
     * 3. Kick off a fresh background /check for that URL and swap to live data.
     * 4. If nothing valid is stored, leave the clean empty state.
     */
    function restore() {
      const state = loadState();
      renderHistory(state.history);
      if (!state.last) return;

      const last = state.last;
      input.value = last.url;
      // Paint the cached card, tagged as a restored result that is re-checking.
      // For a DOWN report this also resumes the downtime counter from downSince.
      render(last.report, { restored: true, checking: true, savedAt: last.savedAt });
      // Background refresh: replace the cached card with live data in place.
      runCheck(last.url, { silent: true, cached: last.report });
    }

    // Cross-tab sync: if another tab records a check, refresh our history so the
    // lists stay consistent. We do not clobber the visible card mid-interaction.
    window.addEventListener('storage', (e) => {
      if (e.key !== STORAGE_KEY) return;
      const state = loadState();
      renderHistory(state.history);
    });

    restore();
  </script>
</body>
</html>`;

/**
 * Create the HTTP server instance (exported for testing without listening).
 *
 * @returns A configured `http.Server`.
 */
export function createServer(): http.Server {
  return http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      // Last-resort guard: never let the process crash on a request error.
      sendJson(res, 500, {
        error: 'Internal server error',
        message: err instanceof Error ? err.message : String(err),
      });
    });
  });
}

/**
 * Route and handle a single request.
 */
export async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  // CORS preflight: browsers send OPTIONS before cross-origin POSTs.
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  // Root path: serve a small landing page documenting the API so that opening
  // the server in a browser is useful rather than a bare 404.
  if (req.method === 'GET' && url.pathname === '/') {
    sendLandingPage(res);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/favicon.ico') {
    sendFavicon(res);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/check') {
    const target = url.searchParams.get('url');
    if (!target) {
      sendJson(res, 400, { error: 'Missing required "url" query parameter' });
      return;
    }
    const options = parseQueryOptions(url.searchParams);
    const report = await checkWebsite(target, options);
    sendJson(res, 200, await withDowntime(report));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/check') {
    let body: { url?: unknown; options?: unknown };
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        error: 'Invalid request body',
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (typeof body.url !== 'string' || body.url.trim() === '') {
      sendJson(res, 400, { error: 'Body must include a non-empty "url" string' });
      return;
    }
    const options = (body.options ?? {}) as CheckerOptions;
    const report = await checkWebsite(body.url, options);
    sendJson(res, 200, await withDowntime(report));
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}

/**
 * Enrich a status report with outage tracking.
 *
 * Records the check outcome in the {@link DowntimeStore} (starting, continuing,
 * or clearing an outage) and attaches the resulting {@link DowntimeInfo} under a
 * `downtime` key. The report is keyed by its normalized `url` so that
 * `google.com` and `https://google.com/` are tracked as the same target.
 *
 * @param report - The report produced by {@link checkWebsite}.
 * @returns The report with a `downtime` field attached.
 */
async function withDowntime(
  report: StatusReport,
): Promise<StatusReportWithDowntime> {
  const downtime = await downtimeStore.record(
    report.url,
    report.status,
    report.checkedAt,
  );
  return { ...report, downtime };
}

/**
 * Parse checker options from query-string parameters.
 */
function parseQueryOptions(params: URLSearchParams): CheckerOptions {
  const options: CheckerOptions = {};

  const timeout = params.get('timeout');
  if (timeout !== null) {
    const parsed = Number.parseInt(timeout, 10);
    if (Number.isFinite(parsed)) {
      options.timeout = parsed;
    }
  }

  const maxRedirects = params.get('maxRedirects');
  if (maxRedirects !== null) {
    const parsed = Number.parseInt(maxRedirects, 10);
    if (Number.isFinite(parsed)) {
      options.maxRedirects = parsed;
    }
  }

  const retries = params.get('retries');
  if (retries !== null) {
    const parsed = Number.parseInt(retries, 10);
    if (Number.isFinite(parsed)) {
      options.retries = parsed;
    }
  }

  const userAgent = params.get('userAgent');
  if (userAgent !== null) {
    options.userAgent = userAgent;
  }

  const ipFamily = params.get('ipFamily');
  if (ipFamily === '4') {
    options.ipFamily = 4;
  } else if (ipFamily === '6') {
    options.ipFamily = 6;
  }

  return options;
}

/**
 * Read and JSON-parse a request body with a hard size limit.
 */
function readJsonBody(
  req: http.IncomingMessage,
): Promise<{ url?: unknown; options?: unknown }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw === '') {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Body is not valid JSON'));
      }
    });

    req.on('error', reject);
  });
}

/**
 * Send the interactive landing page: a URL input, a "Check" button, and a
 * result card that calls the /check endpoint from the browser.
 *
 * Kept intentionally self-contained (inline CSS + JS, no assets) so the API has
 * no static-file dependencies.
 */
function sendLandingPage(res: http.ServerResponse): void {
  const payload = Buffer.from(LANDING_PAGE_HTML, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': payload.length,
  });
  res.end(payload);
}

/** The brand favicon: the pulse mark on a violet tile, as an SVG. */
const FAVICON_SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
  `<rect width="32" height="32" rx="8" fill="#5b54e0"/>` +
  `<path d="M27 16h-4l-3 8-6-16-3 8H4" fill="none" stroke="#fff" ` +
  `stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/**
 * Serve the favicon (as SVG) so browsers requesting /favicon.ico get the brand
 * icon instead of a 404. Cached for a day.
 */
function sendFavicon(res: http.ServerResponse): void {
  const payload = Buffer.from(FAVICON_SVG, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'image/svg+xml',
    'Content-Length': payload.length,
    'Cache-Control': 'public, max-age=86400',
  });
  res.end(payload);
}

/**
 * Serialize and send a JSON response.
 */
function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    // Public read-only API: allow calls from browser JS on any origin.
    ...CORS_HEADERS,
  });
  res.end(payload);
}

// Start the server when this module is the entry point. Using pathToFileURL
// makes the comparison correct across platforms (notably Windows drive paths).
const entry = process.argv[1];
const isMain = entry !== undefined && import.meta.url === pathToFileURL(entry).href;
if (isMain) {
  const server = createServer();
  server.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`Website Status Checker API listening on http://localhost:${PORT}`);
  });
}
