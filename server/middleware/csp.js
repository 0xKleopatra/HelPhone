// Content-Security-Policy middleware for the HelPhone app and ZK prover server.
//
// CSP goals for the checkpoint race fix:
//   1. `connect-src` must allow Horizon polling (main thread and worker
//      contexts) plus Soroban RPC, Friendbot, the ZK prover and CRS host.
//   2. Never use `'unsafe-none'` / `'none'` in connect-src — the UI must not be
//      left blind to Horizon when running inside a sandboxed worker or with
//      COEP credentialless.
//   3. Dedicated workers inherit the document CSP, so listing the origins on
//      the document policy covers `zk-worker` fetches too. `worker-src`
//      explicitly permits blob: workers used by the WASM prover and mapbox.
//   4. COOP/COEP stay aligned with vite config (same-origin + credentialless)
//      so SharedArrayBuffer-less WASM still loads.

export const HORIZON_ORIGINS = Object.freeze([
  'https://horizon-testnet.stellar.org',
  'https://horizon.stellar.org',
]);

export const SOROBAN_RPC_ORIGINS = Object.freeze([
  'https://soroban-testnet.stellar.org',
]);

export const DEFAULT_CONNECT_SRC = Object.freeze([
  'self',
  ...HORIZON_ORIGINS,
  ...SOROBAN_RPC_ORIGINS,
  'https://friendbot.stellar.org',
  'https://helphone.onrender.com',
  'https://crs.aztec.network',
  'https://api.mapbox.com',
  'https://events.mapbox.com',
]);

export const DEFAULT_SCRIPT_SRC = Object.freeze([
  'self',
  "'wasm-unsafe-eval'",
]);

export const DEFAULT_STYLE_SRC = Object.freeze([
  'self',
  "'unsafe-inline'",
  'https://api.mapbox.com',
]);

export const DEFAULT_IMG_SRC = Object.freeze([
  'self',
  'data:',
  'blob:',
  'https://*.mapbox.com',
  'https://*.tiles.mapbox.com',
]);

function normalizeSource(source) {
  if (!source) return null;
  const text = String(source).trim();
  if (!text) return null;
  // Reject attempts to weaken connect-src through config/env.
  if (/unsafe-none/i.test(text) || /'none'/i.test(text)) return null;
  return text;
}

function mergeSources(base, extras = []) {
  const seen = new Set();
  const out = [];
  for (const source of [...base, ...extras]) {
    const normalized = normalizeSource(source);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function directive(name, values) {
  return `${name} ${values.join(' ')}`;
}

/**
 * Build the CSP header value with sensible defaults plus caller extras.
 * Extra connect/script sources are additive; `unsafe-none`/`'none'` are
 * filtered out so neither the middleware nor env config can disable them.
 */
export function buildContentSecurityPolicy({
  extraConnectSrc = [],
  extraScriptSrc = [],
  extraStyleSrc = [],
  extraImgSrc = [],
  proverUrl,
  horizonUrls = [],
  rpcUrls = [],
  frameAncestors = ["'none'"],
} = {}) {
  const connect = mergeSources(DEFAULT_CONNECT_SRC, [
    proverUrl,
    ...horizonUrls,
    ...rpcUrls,
    ...extraConnectSrc,
  ]);
  const script = mergeSources(DEFAULT_SCRIPT_SRC, extraScriptSrc);
  const style = mergeSources(DEFAULT_STYLE_SRC, extraStyleSrc);
  const img = mergeSources(DEFAULT_IMG_SRC, extraImgSrc);

  return [
    directive('default-src', ["'self'"]),
    directive('script-src', script),
    directive('style-src', style),
    directive('img-src', img),
    directive('font-src', ["'self'", 'data:']),
    directive('connect-src', connect),
    directive('media-src', ["'self'", 'blob:']),
    directive('worker-src', ["'self'", 'blob:']),
    directive('child-src', ["'self'", 'blob:']),
    directive('manifest-src', ["'self'"]),
    directive('object-src', ["'none'"]),
    directive('base-uri', ["'self'"]),
    directive('form-action', ["'self'"]),
    directive('frame-ancestors', frameAncestors),
  ].join('; ');
}

/**
 * Headers applied alongside CSP (COOP/COEP keep COEP credentialless behavior
 * consistent with vite.config.js so WASM workers and cross-origin map tiles load).
 */
export function buildSecurityHeaders(options = {}) {
  return {
    'Content-Security-Policy': buildContentSecurityPolicy(options),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'credentialless',
  };
}

/**
 * Express-style middleware that sets the HelPhone security headers.
 * The policy can be overridden per deployment via env-configured origins.
 */
export function cspMiddleware(options = {}) {
  const headers = buildSecurityHeaders(options);
  return function csp(req, res, next) {
    for (const [name, value] of Object.entries(headers)) {
      res.setHeader(name, value);
    }
    if (typeof next === 'function') next();
  };
}

export default cspMiddleware;
