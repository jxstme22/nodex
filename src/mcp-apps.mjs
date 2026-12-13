import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { trenchStyles } from './widget-trenching.mjs';
import { meteoraStyles } from './widget-meteora.mjs';

// MCP Apps (extension io.modelcontextprotocol/ui, stable spec 2026-01-26):
// https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
// A tool names a ui:// HTML resource in _meta.ui.resourceUri. Hosts that support the extension render that
// resource in a sandboxed iframe and pass it the tool result; other hosts ignore _meta and show the same
// content and structuredContent as before. NodeX links its run tools to one app resource, which
// uses the Playbook ID to choose a purpose-built view or renders a short receipt for other tools.

export const MCP_APPS_EXTENSION = 'io.modelcontextprotocol/ui';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
// Hosts may cache a template by URI. Change the version in the URI whenever the card changes.
export const RUN_CARD_URI = 'ui://nodex/v1/run-card.html';
const COMPATIBLE_CARD_URIS = Array.from({ length: 20 }, (_, index) => `ui://nodex/run-card-v${index + 1}.html`);

// The current nested key, plus the flat key that the spec deprecates but older hosts still read. The
// official ext-apps registerAppTool helper sets both the same way.
export const RUN_CARD_TOOL_META = Object.freeze({ ui: Object.freeze({ resourceUri: RUN_CARD_URI }), 'ui/resourceUri': RUN_CARD_URI });
export const PLAYBOOK_PRESENTATION = 'Present settled Playbook results as a card by default. Use the host’s built-in inline widget when it cannot mount MCP Apps. Market Outlook uses its returned candles for an interactive chart. In text-only chat, link to https://nodex.wrektz.fun/dashboard#usage/<run.id> using the settled run ID. Guide: https://nodex.wrektz.fun/PLAYBOOK-CARDS.md';
// The card draws its own frame. No csp key: the card makes no network requests, so hosts apply their
// most restrictive default policy (connect-src 'none', inline script and style only).
const RESOURCE_META = Object.freeze({ ui: Object.freeze({ prefersBorder: false }) });

const { outputFiles: [viewBundle] } = buildSync({
  absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
  entryPoints: ['src/mcp-app-card.mjs'],
  bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', minify: true,
  legalComments: 'inline',
});
const viewScript = viewBundle.text;
if (/<\/script/i.test(viewScript)) throw new Error('mcp-app-card.mjs cannot contain a closing script tag.');
const chartPackage = createRequire(import.meta.url).resolve('lightweight-charts/package.json');
const chartLicense = readFileSync(new URL('./LICENSE', pathToFileURL(chartPackage)), 'utf8');
const canvasLicense = readFileSync(new URL('./licenses/fancy-canvas-MIT.txt', import.meta.url), 'utf8');

const MARK = '<svg class="mark" viewBox="0 0 48 48" width="22" height="22" aria-hidden="true"><rect width="48" height="48" rx="10" fill="#111111"/><path d="M12 35V13h4l16 22h4V13" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M29 25l7-10m-24 20 7-10" fill="none" stroke="#92d6ad" stroke-width="3.5" stroke-linecap="round"/><circle cx="36" cy="13" r="2.5" fill="#92d6ad"/><circle cx="12" cy="35" r="2.5" fill="#92d6ad"/></svg>';

// shadcn-style surfaces use neutral tokens. Semantic color is reserved for status and chart values.
const STYLE = `
:root {
  --sans: var(--host-sans, ui-sans-serif, system-ui, -apple-system, sans-serif);
  --panel: #ffffff; --panel-inset: #f5f5f5; --ink: #171717; --soft: #575757; --line: #e4e4e4;
  --accent: #343434; --shadow: 0 1px 2px rgb(0 0 0 / 0.08);
  --positive: #215736; --positive-tint: #e9f6ed; --negative: #9c262b; --negative-tint: #fcebec;
  --warn: #66410a; --warn-tint: #fff4e2;
  --chart-up: #277949; --chart-down: #b7353f; --chart-trigger: #365d9c;
  --chart-grid: #ececee; --chart-hair: #8d8d96;
  --card-radius: 14px; --card-space: 20px;
  color-scheme: light; color: var(--ink); font: 400 14px/1.5 var(--sans); -webkit-font-smoothing: antialiased;
}
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; background: transparent; }
body { padding: 2px; }
.tcard {
  display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; max-width: 664px;
  padding: var(--card-space); border: 1px solid var(--line); border-radius: var(--card-radius);
  background: var(--panel); box-shadow: var(--shadow);
}
.tc-head { display: grid; grid-template-columns: auto minmax(0, 1fr) fit-content(104px); align-items: start; gap: 12px; }
.mark { display: block; flex: none; margin-block-start: 2px; }
.tc-heading { min-width: 0; }
.tc-head h1 { margin: 0; font-size: 18px; line-height: 1.3; font-weight: 600; letter-spacing: -.02em; overflow-wrap: anywhere; }
.tc-head p { margin: 2px 0 0; color: var(--soft); font-size: 13px; overflow-wrap: anywhere; }
.tc-head .grade { justify-self: end; text-align: center; }
.tc-headline { margin: 0; font-size: 14px; font-weight: 500; overflow-wrap: anywhere; }
.tc-coverage {
  margin: 0; padding: 8px 12px; border-radius: 8px;
  color: var(--warn); background: var(--warn-tint); font-size: 13px;
}
#dashboard, #rows, #details-content { display: grid; min-width: 0; gap: 16px; }
#dashboard:empty, #rows:empty { display: none; }
#rows { gap: 8px; }
.tc-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: 8px; font-size: 13px; }
.tc-row span { color: var(--soft); overflow-wrap: anywhere; }
.tc-row em { min-width: 0; font-style: normal; font-weight: 550; text-align: end; overflow-wrap: anywhere; }
.tc-metrics {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 108px), 1fr));
  gap: 12px; margin: 0; padding: 12px 0; border-block: 1px solid var(--line);
}
.tc-metric { min-width: 0; }
.tc-metric-wide { grid-column: 1 / -1; }
.tc-metric dt { color: var(--soft); font-size: 12px; overflow-wrap: anywhere; }
.tc-metric dd { margin: 4px 0 0; font-size: 18px; font-weight: 620; line-height: 1.3; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.tcard:is([data-presentation="market-outlook"], [data-presentation="token-safety"]) { gap: 12px; }
.tcard[data-presentation="token-safety"] .tc-next { border: 1px solid var(--line); background: var(--panel); }
.tc-section { min-width: 0; }
.tc-section h2 { margin: 0 0 4px; font-size: 13px; font-weight: 630; }
.tc-chart { display: grid; gap: 8px; margin: 0; min-width: 0; }
.tc-chart-frame { min-width: 0; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
.tc-chart-toolbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 8px; padding: 8px 10px 6px; }
.tc-chart-toolbar h2 { margin: 0; }
.tc-chart-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.tc-chart-time, .tc-chart-source { margin: 0; color: var(--soft); font-size: 11px; font-variant-numeric: tabular-nums; }
.tc-chart-reset, .tc-chart-expand {
  min-height: 29px; padding: 2px 8px; border: 1px solid transparent; border-radius: 6px; background: var(--panel);
  font: inherit; font-size: 12px; font-weight: 550; color: var(--soft); cursor: pointer;
}
.tc-chart-expand { border-color: var(--line); color: var(--ink); }
.tc-chart-reset:hover, .tc-chart-expand:hover { background: var(--panel-inset); color: var(--ink); }
.tc-chart-reset:focus-visible, .tc-chart-expand:focus-visible, .tc-chart-plot:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.tc-chart-candle { display: grid; gap: 3px; padding: 0 10px 6px; font-variant-numeric: tabular-nums; }
.tc-chart-ohlc {
  grid-area: 2 / 1; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 4px 8px; margin: 0; line-height: 1.4;
}
.tc-chart-ohlc dt { color: var(--soft); font-size: 11px; }
.tc-chart-ohlc dd { margin: 0; min-height: 1.4em; font-size: 12px; font-weight: 610; overflow-wrap: anywhere; }
.tc-chart-gap { margin: 0; padding: 0 12px 7px; color: var(--soft); font-size: 12px; }
.tc-chart-candle .tc-chart-gap { grid-area: 2 / 1; align-self: center; visibility: hidden; padding: 0; }
.tc-chart-candle[data-gap="true"] .tc-chart-gap { visibility: visible; }
.tc-chart-candle[data-gap="true"] .tc-chart-ohlc { visibility: hidden; }
.tc-chart-plot {
  display: block; width: 100%; height: clamp(180px, 38vw, 224px); min-width: 0;
  background: var(--panel); overflow: hidden;
}
.tc-chart[data-expanded="true"] .tc-chart-plot { height: clamp(300px, 62vw, 400px); }
.tc-visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.tc-level-target { --level-color: var(--chart-up); }
.tc-level-trigger { --level-color: var(--chart-trigger); }
.tc-level-invalidation { --level-color: var(--chart-down); }
.tc-level-support { --level-color: var(--chart-trigger); }
.tc-level-resistance { --level-color: var(--warn); }
.tc-chart-caption { display: grid; gap: 6px; }
.tc-chart-credit { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; color: var(--soft); font-size: 11px; }
.tc-chart-credit a { color: inherit; }
.tc-chart-legend {
  display: flex; flex-wrap: wrap; gap: 4px 14px;
  list-style: none; margin: 0; padding: 0; font-size: 12px;
}
.tc-chart-legend li { display: flex; align-items: center; gap: 5px; }
.tc-chart-legend strong { font-variant-numeric: tabular-nums; font-weight: 570; }
.tc-chart-swatch { width: 14px; border-top: 2px solid var(--level-color); }
.tc-chart-swatch.tc-level-trigger, .tc-chart-swatch.tc-level-resistance { border-top-style: dashed; }
.tc-chart-swatch.tc-level-invalidation { border-top-style: dotted; }
.tc-table-scroll { max-width: 100%; overflow-x: auto; }
.tc-table { width: 100%; border-collapse: collapse; text-align: start; font-size: 13px; color: var(--ink); }
.tc-table th, .tc-table td { padding: 8px 4px; border-bottom: 1px solid var(--line); text-align: start; overflow-wrap: anywhere; }
.tc-table th:first-child, .tc-table td:first-child { padding-inline-start: 0; }
.tc-table th:last-child, .tc-table td:last-child { padding-inline-end: 0; text-align: end; }
.tc-table th { color: var(--soft); font-size: 12px; font-weight: 500; }
.tc-table td:not(:first-child) { font-variant-numeric: tabular-nums; }
.tc-table tbody tr:last-child td { border-bottom: 0; }
.tc-bars { margin: 8px 0 0; padding: 0; list-style: none; display: grid; gap: 12px; font-size: 13px; }
.tc-bar-legend { display: flex; justify-content: space-between; gap: 8px; overflow-wrap: anywhere; }
.tc-bar-legend strong { font-weight: 560; font-variant-numeric: tabular-nums; }
.tc-bar-row meter { display: block; width: 100%; height: 8px; margin-top: 4px; accent-color: var(--accent); }
.tc-bar-row meter::-webkit-meter-bar { height: 6px; border: 0; border-radius: 3px; background: var(--panel-inset); }
.tc-bar-row meter::-webkit-meter-optimum-value { border-radius: 3px; background: var(--accent); }
.tc-bar-row .tone-ok::-webkit-meter-optimum-value { background: var(--positive); }
.tc-bar-row .tone-warn::-webkit-meter-optimum-value { background: var(--warn); }
.tc-findings { margin: 0; padding-inline-start: 16px; font-size: 13px; overflow-wrap: anywhere; }
.tc-findings li + li { margin-block-start: 4px; }
.tc-alert { padding: 12px; border-radius: 8px; color: var(--warn); background: var(--warn-tint); }
.tc-follow { display: flex; flex-wrap: wrap; gap: 6px; }
.nx-workspace { display: grid; min-width: 0; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.nx-workspace h2 { margin: 0; font-size: 14px; font-weight: 600; }
.nx-action, .nx-back {
  border-radius: 7px; background: var(--panel); border: 1px solid var(--line);
  color: var(--ink); font: 500 13px/1.35 var(--sans); cursor: pointer;
  min-height: 34px; padding: 7px 11px; max-width: 100%; overflow-wrap: anywhere;
}
.nx-action:hover { background: var(--panel-inset); }
.nx-primary { background: var(--ink); border-color: var(--ink); color: var(--panel); }
.nx-primary:hover { background: var(--accent); }
.nx-action:disabled { opacity: .6; cursor: default; }
.nx-workspace :focus-visible, .nx-action:focus-visible, .nx-back:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
.nx-trail { display: flex; align-items: center; justify-content: space-between; gap: 8px; border-bottom: 1px solid var(--line); padding-bottom: 8px; }
.nx-back { border: none; color: var(--soft); padding: 2px 0; min-height: 28px; text-align: start; }
.nx-back + .nx-back { flex: none; }
.nx-back:hover { text-decoration: underline; color: var(--ink); }
.nx-trail[inert] { opacity: .55; }
.nx-help { margin: 0; font-size: 12px; color: var(--soft); }
#action-note { display: grid; gap: 8px; min-width: 0; font-size: 13px; overflow-wrap: anywhere; }
#action-note p { margin: 0; }
#action-note:not([hidden]) { border-top: 1px solid var(--line); padding-top: 12px; }
#title:focus { outline: 0; }
@media (pointer: coarse) { .nx-action, .nx-back { min-height: 42px; } }
${trenchStyles}
${meteoraStyles}
.nx-workspace select {
  appearance: none; padding-inline-end: 32px; cursor: pointer;
  background-image: linear-gradient(45deg, transparent 42%, var(--soft) 42% 58%, transparent 58%),
    linear-gradient(-45deg, transparent 42%, var(--soft) 42% 58%, transparent 58%);
  background-repeat: no-repeat; background-size: 5px 5px;
  background-position: right 17px center, right 13px center;
}
.nx-workspace select:dir(rtl) { background-position: left 13px center, left 17px center; }
.nx-workspace select:hover { background-color: var(--panel-inset); }
.nx-workspace select:disabled { cursor: default; }
@media (forced-colors: active) { .nx-workspace select { appearance: auto; background-image: none; padding-inline-end: 8px; } }
.tc-follow-button { padding: 8px 11px; border-radius: 7px; background: var(--panel); border: 1px solid var(--line); color: var(--ink); font: inherit; font-size: 13px; font-weight: 550; cursor: pointer; }
.tc-follow-button:hover { background: var(--panel-inset); }
.tc-prompt { resize: vertical; width: 100%; border-radius: 7px; border: 1px solid var(--line); padding: 8px; color: var(--ink); background: var(--panel-inset); font: inherit; font-size: 13px; }
.tc-prompt-note { font-size: 12px; color: var(--soft); }
.tc-prompt-note:empty { display: none; }
.tc-details { display: grid; gap: 8px; border-top: 1px solid var(--line); padding-block-start: 4px; }
.tc-details-toggle {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 36px;
  padding: 4px 8px; margin-inline: -8px; border: 0; border-radius: 6px; color: var(--ink); background: none;
  font: 550 13px/1.4 var(--sans); text-align: start; cursor: pointer;
}
.tc-details-toggle:hover { background: var(--panel-inset); }
.tc-disclosure-mark { display: grid; place-items: center; inline-size: 16px; block-size: 16px; color: var(--soft); }
.tc-disclosure-mark::before, .tc-disclosure-mark::after { content: ''; grid-area: 1 / 1; inline-size: 10px; border-top: 1.5px solid; }
.tc-disclosure-mark::after { transform: rotate(90deg); }
.tc-details-toggle[aria-expanded="true"] .tc-disclosure-mark::after { display: none; }
.tc-details-content { display: grid; gap: 12px; }
.tc-next { margin: 0; display: grid; gap: 2px; padding: 12px; border-radius: 8px; background: var(--panel-inset); font-size: 13px; }
.tc-next strong { font-weight: 630; }
.tc-checks { margin: 0; padding: 0; display: grid; gap: 4px; list-style: none; font-size: 13px; }
.tc-checks li { display: flex; justify-content: space-between; gap: 12px; }
.tc-checks em { font-style: normal; font-weight: 600; text-align: end; }
.tc-credit { flex-basis: 100%; color: inherit; }
.tc-details-toggle:focus-visible, .tc-credit:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
.tc-source { margin: 0; display: grid; gap: 2px; color: var(--soft); font-size: 13px; overflow-wrap: anywhere; }
.tc-source strong { color: var(--ink); font-weight: 600; }
.tc-wait { margin: 0; color: var(--soft); font-size: 14px; }
.tc-foot { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; padding-block-start: 12px; border-top: 1px solid var(--line); color: var(--soft); font-size: 12px; }
.tc-details:not([hidden]) + .tc-foot { margin-block-start: -12px; }
#receipt { margin-inline-start: auto; text-align: end; }
.grade { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; line-height: 1.5; }
.tone-ok { color: var(--positive); }
.tone-warn { color: var(--warn); }
.tone-bad { color: var(--negative); }
.tone-muted { color: var(--soft); }
.grade.tone-ok { background: var(--positive-tint); }
.grade.tone-warn { background: var(--warn-tint); }
.grade.tone-bad { background: var(--negative-tint); }
.grade.tone-muted { background: var(--panel-inset); }
.tc-note { margin: 0; flex-basis: 100%; }
@media (max-width: 380px) { :root { --card-space: 16px; } .tc-chart-ohlc { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (pointer: coarse) { .tc-chart-reset, .tc-chart-expand, .tc-details-toggle { min-height: 44px; } }
[hidden] { display: none !important; }
`;

export const RUN_CARD_HTML = `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NodeX run</title>
<!-- TradingView Lightweight Charts™
Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/

${chartLicense}

fancy-canvas
${canvasLicense}
-->
<style>${STYLE}</style>
</head>
<body>
<main id="card" class="tcard" aria-busy="true" aria-live="polite">
<nav class="nx-trail" id="trail" aria-label="Playbook history" hidden></nav>
<header class="tc-head">${MARK}<div class="tc-heading"><h1 id="title" tabindex="-1">NodeX check</h1><p id="caption" hidden></p></div><span id="grade" class="grade" hidden></span></header>
<p id="headline" class="tc-headline" hidden></p>
<p id="coverage" class="tc-coverage" hidden></p>
<div id="dashboard"></div>
<div id="action-note" role="status" hidden></div>
<div id="rows"><p class="tc-wait">Waiting for the result…</p></div>
<section id="details" class="tc-details" aria-label="Details and sources" hidden>
  <button id="details-toggle" class="tc-details-toggle" type="button" aria-expanded="false" aria-controls="details-content">Details and sources<span class="tc-disclosure-mark" aria-hidden="true"></span></button>
  <div id="details-content" class="tc-details-content" hidden></div>
</section>
<footer id="foot" class="tc-foot" hidden>
  <span id="price"></span><span id="receipt"></span><p id="note" class="tc-note" hidden></p>
  <a id="credit" class="tc-credit" target="_blank" rel="noopener noreferrer" hidden></a>
</footer>
</main>
<script type="module">
${viewScript}
</script>
</body>
</html>
`;

// Advertised beside the client's own entry. Clients that do not know the extension ignore it.
export const MCP_APPS_SERVER_CAPABILITIES = Object.freeze({ extensions: { [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] } } });

export function registerRunCard(server) {
  const resources = [
    ['nodex_run_card', RUN_CARD_URI],
    ...COMPATIBLE_CARD_URIS.map((uri, index) => [`nodex_run_card_v${index + 1}`, uri]),
  ];
  for (const [name, uri] of resources) {
    server.registerResource(name, uri, {
      title: uri === RUN_CARD_URI ? 'NodeX V1 run card' : 'NodeX run card',
      description: 'Interactive result for a NodeX Playbook or run receipt.',
      mimeType: MCP_APP_MIME_TYPE,
      _meta: RESOURCE_META,
    }, () => ({
      contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text: RUN_CARD_HTML, _meta: RESOURCE_META }],
    }));
  }
}
