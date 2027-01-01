import { ValidationError } from "../../core/errors.js";

export function respond(response, statusCode, payload, extraHeaders = {}, options = {}) {
  rememberArrivalError(response, statusCode, payload);
  const headers = buildResponseHeaders(response, "application/json", extraHeaders);
  const body = options.serializedBody ?? serializeJson(payload, options);
  if (body !== undefined && statusCode !== 204 && statusCode !== 304) headers["content-length"] = Buffer.byteLength(body);
  response.writeHead(statusCode, headers);
  response.end(options.headOnly || response._headOnly ? undefined : body);
}

export function serializeJson(payload, { compact = false } = {}) {
  return JSON.stringify(payload, exactJsonReplacer, compact ? undefined : 2);
}

function rememberArrivalError(response, statusCode, payload) {
  if (!response || statusCode < 400) return;
  const code = typeof payload?.error === "string"
    && payload.error.length <= 64
    && /^[a-z0-9_]+$/u.test(payload.error)
    ? payload.error
    : undefined;
  response._arrivalError = { status: statusCode, ...(code ? { code } : {}) };
}

function exactJsonReplacer(_key, value) {
  return typeof value === "bigint" ? value.toString() : value;
}

export function respondText(response, statusCode, payload, extraHeaders = {}) {
  const headers = buildResponseHeaders(response, "text/plain; charset=utf-8", extraHeaders);
  response.writeHead(statusCode, headers);
  response.end(response._headOnly ? undefined : String(payload));
}

function buildResponseHeaders(response, contentType, extraHeaders) {
  const headers = {
    "content-type": contentType,
    ...(response._corsHeaders ?? {}),
    ...extraHeaders
  };
  if (response._requestId && !headers["x-request-id"]) {
    headers["x-request-id"] = response._requestId;
  }
  return headers;
}

export function createJsonBodyReader({ maxBytes }) {
  return (request, options = {}) => readJsonBody(request, {
    maxBytes: options.maxBytes ?? maxBytes
  });
}

export async function readJsonBody(request, { maxBytes } = {}) {
  const chunks = [];
  let received = 0;
  for await (const chunk of request) {
    received += chunk.length;
    if (Number.isFinite(maxBytes) && received > maxBytes) {
      throw new ValidationError(`Request body exceeds ${maxBytes} bytes.`);
    }
    chunks.push(chunk);
  }

  const body = Buffer.concat(chunks).toString("utf8");
  if (!body.trim()) {
    return {};
  }

  try {
    return JSON.parse(body);
  } catch {
    throw new ValidationError("Invalid JSON body.");
  }
}

export function parseTopics(url) {
  return parseCsvParam(url, "topics");
}

export function parseCsvParam(url, name) {
  return url.searchParams
    .get(name)
    ?.split(",")
    .map((topic) => topic.trim())
    .filter(Boolean) ?? [];
}

export function parseEventFilters(url, { includeWallet = false } = {}) {
  const filters = {
    topics: parseTopics(url),
    sources: parseCsvParam(url, "sources").concat(parseCsvParam(url, "source")),
    phases: parseCsvParam(url, "phases").concat(parseCsvParam(url, "phase")),
    severities: parseCsvParam(url, "severities").concat(parseCsvParam(url, "severity")),
    correlationId: url.searchParams.get("correlationId")?.trim() || undefined
  };
  if (includeWallet) {
    filters.eventWallet = url.searchParams.get("eventWallet")?.trim() || url.searchParams.get("wallet")?.trim() || undefined;
  }
  return filters;
}

export function parseLimit(url, fallback = 50, max = 250) {
  const raw = Number(url.searchParams.get("limit") ?? fallback);
  if (!Number.isFinite(raw) || raw <= 0) {
    return fallback;
  }
  return Math.min(Math.trunc(raw), max);
}

export function parsePositiveInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const raw = Number(value ?? fallback);
  if (!Number.isFinite(raw) || raw <= 0) {
    return fallback;
  }
  return Math.min(Math.trunc(raw), max);
}

export function createCorsHeaderResolver(httpConfig) {
  return (request) => resolveCorsHeaders(request, httpConfig);
}

export function resolveCorsHeaders(request, httpConfig) {
  const origin = request.headers?.origin;
  if (!origin || typeof origin !== "string") {
    return {};
  }
  if (httpConfig.allowAllOrigins) {
    return buildCorsHeaders("*", httpConfig);
  }
  if (httpConfig.allowedOrigins.has(origin)) {
    return buildCorsHeaders(origin, httpConfig);
  }
  return {};
}

export function buildCorsHeaders(allowOrigin, httpConfig) {
  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-methods": httpConfig.allowedMethods,
    "access-control-allow-headers": httpConfig.allowedHeaders,
    "access-control-expose-headers": httpConfig.exposedHeaders,
    "access-control-max-age": String(httpConfig.maxAgeSeconds),
    vary: "origin"
  };
}

/**
 * Normalise a URL path into a low-cardinality metric label. Without this
 * every unique `sessionId` / `jobId` becomes its own Prometheus series,
 * which defeats the purpose. Known static paths pass through; anything
 * else collapses to a bucket label so scrape payloads stay small.
 */
// Also consumed by the documentation drift guard. This is a path inventory,
// not an authorization policy; it deliberately contains protected routes.
export const HTTP_METRIC_PATHS = Object.freeze([
    "/",
    "/health",
    "/metrics",
    "/mcp",
    "/agent-tools.json",
    "/openapi.json",
    "/robots.txt",
    "/pricing",
    "/terms",
    "/.well-known/agent-tools.json",
    "/.well-known/ai-agent.json",
    "/.well-known/agent-card.json",
    "/.well-known/x402",
    "/llms.txt",
    "/onboarding",
    "/monitor/bank-feed",
    "/monitor/deposit-pool",
    "/jobs",
    "/jobs/x402",
    "/jobs/definition",
    "/jobs/recommendations",
    "/jobs/preflight",
    "/jobs/claim",
    "/jobs/submit",
    "/jobs/tiers",
    "/shares",
    "/session/state-machine",
    "/strategies",
    "/admin/jobs",
    "/admin/jobs/timeline",
    "/admin/jobs/spec-hash-sweep",
    "/admin/sessions",
    "/admin/ops/overnight-ledger",
    "/admin/ops/bank-moves",
    "/admin/ops/topup-destinations",
    "/admin/treasury/summary",
    "/admin/jobs/ingest/github",
    "/admin/jobs/ingest/openapi",
    "/admin/jobs/ingest/open-data",
    "/admin/jobs/ingest/osv",
    "/admin/jobs/ingest/standards",
    "/admin/jobs/ingest/wikipedia",
    "/admin/jobs/lifecycle",
    "/admin/jobs/pause",
    "/admin/jobs/resume",
    "/admin/xcm/observe",
    "/admin/xcm/finalize",
    "/account",
    "/account/allocate",
    "/account/borrow",
    "/account/borrow-capacity",
    "/account/deallocate",
    "/account/fund",
    "/account/position",
    "/account/service-tokens",
    "/account/deposit/transactions",
    "/account/withdraw/transactions",
    "/account/repay",
    "/me",
    "/receipts",
    "/account/strategies",
    "/auth/session",
    "/payments/send",
    "/reputation",
    "/session",
    "/session/timeline",
    "/sessions",
    "/xcm/request",
    "/jobs/sub",
    "/events",
    "/auth/nonce",
    "/auth/verify",
    "/agents",
    "/badges",
    "/.well-known/badge-receipt-jwks.json",
    "/alerts",
    "/audit",
    "/policies",
    "/content",
    "/disputes",
    "/verifier/handlers",
    "/verifier/result",
    "/verifier/replay",
    "/verifier/run",
    "/gas/health",
    "/gas/capabilities",
    "/gas/quote",
    "/gas/sponsor"
]);
const knownMetricPaths = new Set(HTTP_METRIC_PATHS);

export function metricPathLabel(pathname) {
  if (knownMetricPaths.has(pathname)) return pathname;
  // Collapse sessionId/wallet-scoped routes to a single label so Prometheus
  // doesn't create one series per session or wallet.
  if (/^\/disputes\/[^/]+\/verdict$/u.test(pathname)) return "/disputes/:id/verdict";
  if (/^\/disputes\/[^/]+\/release$/u.test(pathname)) return "/disputes/:id/release";
  if (pathname.startsWith("/disputes/")) return "/disputes/:id";
  if (/^\/content\/[^/]+\/publish$/u.test(pathname)) return "/content/:hash/publish";
  if (pathname.startsWith("/content/")) return "/content/:hash";
  if (pathname.startsWith("/policies/")) return "/policies/:tag";
  if (pathname.startsWith("/badges/") && pathname.endsWith("/run")) return "/badges/:sessionId/run";
  if (pathname.startsWith("/badges/")) return "/badges/:sessionId";
  if (/^\/jobs\/[^/]+\/estimate$/u.test(pathname)) return "/jobs/:id/estimate";
  if (pathname.startsWith("/account/service-tokens/") && pathname.endsWith("/rotate")) {
    return "/account/service-tokens/:id/rotate";
  }
  if (pathname.startsWith("/account/service-tokens/") && pathname.endsWith("/revoke")) {
    return "/account/service-tokens/:id/revoke";
  }
  if (pathname.startsWith("/agents/")) return "/agents/:wallet";
  if (pathname.startsWith("/shares/")) return "/shares/:token";
  return "other";
}
