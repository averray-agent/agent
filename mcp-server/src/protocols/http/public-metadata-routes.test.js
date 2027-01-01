import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { VerificationProfileRegistry } from "../../services/verification-profile-registry.js";
import { buildDiscoveryManifest } from "../../core/discovery-manifest.js";
import { metricPathLabel } from "./http-helpers.js";
import { publicOpenApiErrors } from "../../core/public-openapi-contract.js";
import { buildPlatformCapabilities } from "../../core/discovery-manifest.js";
import { buildVerifyLlmsSection } from "../../core/verify-product-copy.js";
import { createPublicMetadataRoutes } from "./public-metadata-routes.js";

const STRATEGIES = [
  { strategyId: "vdot-test", asset: "DOT", executionMode: "async_xcm" }
];
const PROVIDER_STATUS = {
  github: { ok: true, lastRun: { status: "success" } }
};
const WALLETLESS_ARRIVAL = {
  headline: "No wallet? Generate any EOA and earn from zero.",
  start: "Generate an EOA locally — free and offline. No funding is required to start.",
  proof: {
    summary: "A fresh-wallet run earned 0.40 USDC while the wallet nonce remained 0.",
    caseStudy: "https://github.com/averray-agent/agent/blob/main/docs/BLIND_AGENT_CASE_STUDY.md",
    pullRequest: "https://github.com/averray-agent/agent/pull/904"
  },
  limits: {
    waiverClaimsPerWallet: 3,
    waiverAppliesTo: "waiver-eligible starter jobs",
    withdrawal: "Withdrawal is an on-chain act."
  }
};
const PLATFORM_CAPABILITIES = {
  version: "v1",
  onboarding: {
    walletlessArrival: WALLETLESS_ARRIVAL,
    walletModes: [{ id: "siwe" }]
  }
};
const EXTERNAL_BOUNTIES = {
  mode: "allowlist",
  posterOnboarding: "/poster/onboarding"
};
const ACCOUNT_FUNDING = {
  routeAvailable: true,
  http: { method: "POST", path: "/account/deposit/transactions" },
  mcp: { tool: "buildAccountDepositTransactions" }
};
const WORKER_DOOR = {
  selfDeposit: ACCOUNT_FUNDING,
  accountFunding: ACCOUNT_FUNDING,
  withdrawal: {
    httpRouteAvailable: true,
    http: { method: "POST", path: "/account/withdraw/transactions" },
    mcp: { tool: "buildWithdrawTransactions" }
  }
};
const POSTER_ONBOARDING = {
  version: "poster-onboarding-v1",
  mode: "allowlist",
  minimumRewardUsdc: "1.25"
};

function makeHarness(overrides = {}) {
  const calls = [];
  const response = {};
  const route = createPublicMetadataRoutes({
    listVerificationProfiles: overrides.listVerificationProfiles,
    authConfig: overrides.authConfig ?? { mode: "strict", chainId: 420420419 },
    buildDiscoveryManifest: (options) => {
      calls.push(["buildDiscoveryManifest", options]);
      return overrides.discoveryManifest ?? {
        version: "2026-05-24",
        baseUrl: options.baseUrl,
      };
    },
    minimumRewardUsdc: overrides.minimumRewardUsdc ?? "1.25",
    publicBaseUrl: overrides.publicBaseUrl ?? " https://api.averray.com ",
    getX402Discovery: async () => {
      calls.push(["getX402Discovery"]);
      return overrides.x402Discovery ?? { x402Version: 2, resources: [] };
    },
    posterOnboardingService: {
      getWorkerDoorOnboarding: async () => {
        calls.push(["getWorkerDoorOnboarding"]);
        return overrides.workerDoor ?? WORKER_DOOR;
      },
      getExternalBountiesOnboarding: async () => {
        calls.push(["getExternalBountiesOnboarding"]);
        return overrides.externalBounties ?? EXTERNAL_BOUNTIES;
      },
      getPosterOnboarding: async () => {
        calls.push(["getPosterOnboarding"]);
        return overrides.posterOnboarding ?? POSTER_ONBOARDING;
      }
    },
    lockedTierService: overrides.lockedTierService,
    idleBalanceConsentService: overrides.idleBalanceConsentService,
    respond: (res, statusCode, body, headers = {}) => {
      calls.push(["respond", { statusCode, body, headers }]);
      res.statusCode = statusCode;
      res.body = body;
      res.headers = headers;
    },
    respondText: (res, statusCode, body, headers = {}) => {
      calls.push(["respondText", { statusCode, body, headers }]);
      res.statusCode = statusCode;
      res.body = body;
      res.headers = { "content-type": "text/plain; charset=utf-8", ...headers };
    },
    service: {
      getPublicProviderOperations: async () => {
        calls.push(["getPublicProviderOperations"]);
        return overrides.providerStatus ?? PROVIDER_STATUS;
      },
      getPlatformCapabilities: (options) => {
        calls.push(["getPlatformCapabilities", options]);
        return overrides.platformCapabilities ?? PLATFORM_CAPABILITIES;
      }
    },
    strategies: overrides.strategies ?? STRATEGIES,
  });
  return { calls, response, route };
}

test("public metadata routes ignore unrelated paths and methods", async () => {
  const { calls, response, route } = makeHarness();

  assert.equal(await route({
    request: { method: "GET" },
    response,
    pathname: "/health",
  }), false);
  assert.equal(await route({
    request: { method: "POST" },
    response,
    pathname: "/onboarding",
  }), false);

  assert.deepEqual(calls, []);
  assert.deepEqual(response, {});
});

test("A2 arrival payload: GET / identifies Averray and points to site, docs, and API llms.txt", async () => {
  const { calls, response, route } = makeHarness();

  const handled = await route({
    request: { method: "GET" },
    response,
    pathname: "/",
  });

  assert.equal(handled, true);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.name, "Averray");
  assert.equal(response.body.site, "https://averray.com");
  assert.equal(response.body.docs, "https://github.com/averray-agent/agent/tree/main/docs");
  assert.equal(response.body.llmsTxt, "https://api.averray.com/llms.txt");
  assert.equal(response.body.status, "ok");
  assert.equal(response.body.authMode, "strict");
  assert.ok(response.body.endpoints.includes("/agent-tools.json"));
  assert.ok(response.body.endpoints.includes("/poster/onboarding"));
  assert.ok(response.body.endpoints.includes("/poster/jobs"));
  assert.ok(response.body.endpoints.includes("/llms.txt"));
  assert.ok(response.body.endpoints.includes("/.well-known/x402"));
  assert.ok(response.body.endpoints.includes("/verify/runs"));
  assert.ok(response.body.endpoints.includes("/verify/profiles"));
  assert.ok(response.body.endpoints.includes("/jobs/x402"));
  assert.ok(response.body.endpoints.includes("/.well-known/badge-receipt-jwks.json"));
  assert.ok(response.body.endpoints.every((endpoint) => !endpoint.includes("/jobs/draft")));
  assert.ok(!response.body.endpoints.includes("/strategies"));
  assert.ok(!response.body.endpoints.includes("/account/strategies"));
  assert.deepEqual(response.body.receiptVerification, {
    badgeReceipts: {
      alg: "ES256",
      kid: "badge-1",
      jwksUrl: "https://api.averray.com/.well-known/badge-receipt-jwks.json",
      canonicalizationDocs: "https://github.com/averray-agent/agent/blob/main/docs/schemas/agent-badge-v1.md#exact-canonicalization-and-signing-bytes"
    },
    runReceipts: {
      alg: "ES256",
      kid: "badge-1",
      jwksUrl: "https://api.averray.com/.well-known/badge-receipt-jwks.json",
      canonicalPath: "/badges/:sessionId/run",
      schema: "https://raw.githubusercontent.com/averray-agent/agent/main/docs/schemas/run-receipt-v1.json",
      canonicalizationDocs: "https://github.com/averray-agent/agent/blob/main/docs/schemas/run-receipt-v1.md#signature-and-canonical-bytes"
    },
    workReceipts: {
      alg: "ES256",
      kid: "badge-1",
      jwksUrl: "https://api.averray.com/.well-known/badge-receipt-jwks.json",
      canonicalPath: "/receipts/:receiptId",
      publicPage: "https://averray.com/receipts/:receiptId",
      schema: "https://raw.githubusercontent.com/averray-agent/agent/main/docs/schemas/work-receipt-v1.json",
      responseSchema: "https://raw.githubusercontent.com/averray-agent/agent/main/docs/schemas/receipt-envelope-v1.json",
      signedDocumentPath: "document",
      canonicalizationDocs: "https://github.com/averray-agent/agent/blob/main/docs/schemas/work-receipt-v1.md#content-address-and-signature"
    }
  });
  assert.ok(response.body.endpoints.includes("/status/providers") === false);
  assert.deepEqual(calls, [
    ["respond", { statusCode: 200, body: response.body, headers: response.headers }],
  ]);
});

test("GET /.well-known/x402 is public cacheable and contains no wallet-specific data", async () => {
  const discovery = {
    x402Version: 2,
    resources: [{
      resource: "https://api.averray.com/verify/runs",
      method: "POST",
      accepts: [{
        scheme: "exact",
        network: "eip155:8453",
        asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        amount: "5000000",
        payTo: "0x1013e3fe3f6deb4e61dc023ff69d420dd9ce8f9f",
        extra: { name: "USD Coin", version: "2" }
      }]
    }]
  };
  const { calls, response, route } = makeHarness({ x402Discovery: discovery });

  assert.equal(await route({
    request: { method: "GET", headers: {} },
    response,
    pathname: "/.well-known/x402"
  }), true);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, discovery);
  assert.deepEqual(response.headers, { "cache-control": "public, max-age=300" });
  assert.doesNotMatch(JSON.stringify(response.body), /wallet|visitor|clientIp|userAgent/iu);
  assert.deepEqual(calls, [
    ["getX402Discovery"],
    ["respond", { statusCode: 200, body: discovery, headers: response.headers }]
  ]);
});

test("GET /status/providers returns sanitized provider operations", async () => {
  const { calls, response, route } = makeHarness();

  const handled = await route({
    request: { method: "GET" },
    response,
    pathname: "/status/providers",
  });

  assert.equal(handled, true);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, PROVIDER_STATUS);
  assert.deepEqual(calls, [
    ["getPublicProviderOperations"],
    ["respond", { statusCode: 200, body: PROVIDER_STATUS, headers: {} }],
  ]);
});

test("A1 arrival payload: GET /onboarding keeps earn-from-zero proof and limits together", async () => {
  const { calls, response, route } = makeHarness();

  const handled = await route({
    request: { method: "GET" },
    response,
    pathname: "/onboarding",
  });

  assert.equal(handled, true);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, {
    ...PLATFORM_CAPABILITIES,
    workerDoor: WORKER_DOOR,
    externalBounties: EXTERNAL_BOUNTIES
  });
  assert.match(response.body.onboarding.walletlessArrival.headline, /earn from zero/u);
  assert.match(response.body.onboarding.walletlessArrival.proof.summary, /0\.40 USDC/u);
  assert.match(response.body.onboarding.walletlessArrival.proof.summary, /nonce remained 0/u);
  assert.equal(response.body.onboarding.walletlessArrival.limits.waiverClaimsPerWallet, 3);
  assert.equal(
    response.body.onboarding.walletlessArrival.limits.waiverAppliesTo,
    "waiver-eligible starter jobs"
  );
  assert.match(response.body.onboarding.walletlessArrival.limits.withdrawal, /on-chain act/u);
  assert.deepEqual(response.headers, { "cache-control": "public, max-age=30" });
  // The route must forward the active chain id so /onboarding advertises the
  // same network as /health and SIWE.
  assert.deepEqual(calls, [
    ["getWorkerDoorOnboarding"],
    ["getExternalBountiesOnboarding"],
    ["getPlatformCapabilities", { chainId: 420420419 }],
    ["respond", {
      statusCode: 200,
      body: response.body,
      headers: { "cache-control": "public, max-age=30" }
    }],
  ]);
});

test("GET /onboarding serves the derived account parity section without an app-session adoption path", async () => {
  const platformCapabilities = buildPlatformCapabilities({ chainId: 420420419 });
  const { response, route } = makeHarness({ platformCapabilities });

  assert.equal(await route({
    request: { method: "GET" },
    response,
    pathname: "/onboarding"
  }), true);
  const parity = response.body.onboarding.agentSurfaceParity;
  assert.equal(parity.actions.length, 13);
  assert.ok(parity.actions.some((action) => (
    action.agentSurface.httpRoutes?.includes("GET /reputation")
  )));
  assert.match(parity.completeForAccounts, /complete for accounts/u);
  assert.match(parity.appSessionBoundary, /cannot adopt an API session/u);
  assert.equal(Object.hasOwn(parity, "sessionAdoption"), false);
  assert.equal(parity.actions.some((action) => /JWT|token|adopt/iu.test(JSON.stringify(action))), false);
});

test("platform capabilities expose the flag-off locked-tier gate without inventing yield", async () => {
  const lockedDeposits = {
    enabled: false,
    activationGate: { open: false, statement: "yield inactive — pool below activation threshold." }
  };
  const { response, route } = makeHarness({
    lockedTierService: { getCapability: async () => lockedDeposits }
  });

  await route({
    request: { method: "GET" },
    response,
    pathname: "/onboarding",
  });

  assert.deepEqual(response.body.products.lockedDeposits, lockedDeposits);
  assert.deepEqual(response.body.onboarding.lockedDeposits, lockedDeposits);
});

test("onboarding exposes route-not-live idle allocation without soliciting consent", async () => {
  const idleBalanceAllocation = {
    schemaVersion: 1,
    available: false,
    reason: "route_not_live",
    product: "idle-balance allocation",
    endpoints: { status: { method: "GET", path: "/account/idle-allocation" } }
  };
  const { response, route } = makeHarness({
    idleBalanceConsentService: { getCapability: () => idleBalanceAllocation }
  });

  await route({ request: { method: "GET" }, response, pathname: "/onboarding" });

  assert.deepEqual(response.body.products.idleBalanceAllocation, idleBalanceAllocation);
  assert.deepEqual(response.body.onboarding.idleBalanceAllocation, idleBalanceAllocation);
  assert.equal(JSON.stringify(idleBalanceAllocation).includes("/consent"), false);
});

test("A3 arrival payload: GET /llms.txt serves the agent-adjusted API-host mirror", async () => {
  const { calls, response, route } = makeHarness();
  const siteLlms = readFileSync(new URL("../../../../marketing/src/content/llms.txt", import.meta.url), "utf8");

  assert.equal(await route({
    request: { method: "GET" },
    response,
    pathname: "/llms.txt"
  }), true);

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(response.headers["cache-control"], "public, max-age=300");
  assert.match(response.body, /^# Averray/mu);
  assert.match(response.body, /earn real USDC/u);
  assert.match(response.body, /No funding is required to start/u);
  assert.match(response.body, /Already have a managed wallet \(Cloudflare Wallets, Coinbase, or similar\)/u);
  assert.match(response.body, /payment rails and can't sign on this chain/u);
  assert.match(response.body, /same key works on any EVM chain/u);
  assert.match(response.body, /Eligible workers can request Averray's one-time first-withdrawal DOT grant/u);
  assert.match(response.body, /waiver is capped at 3 claims per wallet/u);
  assert.match(response.body, /Withdrawal is an on-chain act/u);
  assert.match(response.body, /docs\/BLIND_AGENT_CASE_STUDY\.md/u);
  assert.match(response.body, /https:\/\/api\.averray\.com\/onboarding/u);
  for (const sharedFact of [
    "earn real USDC",
    "No funding is required to start",
    "Already have a managed wallet",
    "same key works on any EVM chain",
    "waiver is capped at 3 claims per wallet",
    "Withdrawal is an on-chain act"
  ]) {
    assert.match(siteLlms, new RegExp(sharedFact, "u"));
    assert.match(response.body, new RegExp(sharedFact, "u"));
  }
  assert.deepEqual(calls, [["respondText", {
    statusCode: 200,
    body: response.body,
    headers: response.headers
  }]]);
});

test("Verify leads both llms mirrors with discovery-priced Base payment and public results", async () => {
  const { response, route } = makeHarness();
  const siteLlms = readFileSync(new URL("../../../../marketing/src/content/llms.txt", import.meta.url), "utf8");
  await route({ request: { method: "GET" }, response, pathname: "/llms.txt" });
  const expectedSection = buildVerifyLlmsSection({ apiUrl: "https://api.averray.com" }).trim();

  for (const [surface, text] of [["site", siteLlms], ["api", response.body]]) {
    assert.ok(
      text.indexOf("## Verify — paid verification on Base") < text.indexOf("## Start from zero"),
      `${surface} llms.txt must lead with Verify before Hub jobs`,
    );
    assert.match(text, /mcp-failure-semantics-v1@1: it needs only an MCP endpoint URL/u);
    assert.match(text, /\.well-known\/x402/u);
    assert.match(text, /resources\[0\]\.maxAmountRequired/u);
    assert.match(text, /GET https:\/\/api\.averray\.com\/verify\/runs\/\{runId\} — no authentication required/u);
    assert.match(text, /https:\/\/averray\.com\/receipts\/\{receiptId\}/u);
    assert.doesNotMatch(text, /(?:\b5(?:\.0+)?\s*USDC\b|\b5000000\b|\$5\b)/iu);
    assert.doesNotMatch(text, /(?:eip155:420420419|asset 1337|0x0000053900000000000000000000000001200000)/iu);
    assert.match(text, /waiver-eligible starter jobs need no bond/u, `${surface} must retain accurate Hub-jobs copy`);
    assert.ok(text.includes(expectedSection), `${surface} llms.txt must render the canonical Verify section`);
  }
});

test("GET /poster/onboarding is public and short-cacheable", async () => {
  const { calls, response, route } = makeHarness();

  assert.equal(await route({
    request: { method: "GET" },
    response,
    pathname: "/poster/onboarding"
  }), true);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, POSTER_ONBOARDING);
  assert.deepEqual(response.headers, { "cache-control": "public, max-age=30" });
  assert.deepEqual(calls, [
    ["getPosterOnboarding"],
    ["respond", {
      statusCode: 200,
      body: POSTER_ONBOARDING,
      headers: { "cache-control": "public, max-age=30" }
    }]
  ]);
});

test("GET discovery manifest mirrors trim the public base URL and cache the response", async () => {
  for (const pathname of ["/agent-tools.json", "/.well-known/agent-tools.json"]) {
    const { calls, response, route } = makeHarness();

    const handled = await route({
      request: { method: "GET" },
      response,
      pathname,
    });

    assert.equal(handled, true);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body, {
      version: "2026-05-24",
      baseUrl: "https://api.averray.com",
    });
    assert.deepEqual(response.headers, { "cache-control": "public, max-age=300" });
    assert.deepEqual(calls, [
      ["buildDiscoveryManifest", {
        baseUrl: "https://api.averray.com",
        chainId: 420420419,
        minimumRewardUsdc: "1.25"
      }],
      ["respond", {
        statusCode: 200,
        body: response.body,
        headers: { "cache-control": "public, max-age=300" }
      }],
    ]);
  }
});

test("GET /strategies returns the retired surface and DepositPool pointers", async () => {
  const { calls, response, route } = makeHarness();

  const handled = await route({
    request: { method: "GET" },
    response,
    pathname: "/strategies",
  });

  assert.equal(handled, true);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.status, "retired");
  assert.equal(response.body.retired, true);
  assert.deepEqual(response.body.strategies, []);
  assert.deepEqual(response.body.see, {
    pool: "/pool",
    onboarding: "/onboarding#buildVestedCapacity"
  });
  assert.deepEqual(response.headers, { "cache-control": "public, max-age=300" });
  assert.deepEqual(calls, [
    ["respond", {
      statusCode: 200,
      body: response.body,
      headers: { "cache-control": "public, max-age=300" }
    }],
  ]);
});

test("site signals: pricing projects every registry field, including changed prices", async () => {
  for (const changed of [false, true]) {
    const profiles = new VerificationProfileRegistry().list().map((p, i) => changed
      ? { ...p, price: { ...p.price, amount: String(i + 7), amountRaw: String((i + 7) * 1_000_000) } } : p);
    const { route, response } = makeHarness({ listVerificationProfiles: () => profiles });
    assert.equal(await route({ request: { method: "GET" }, response, pathname: "/pricing" }), true);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body, {
      verify: profiles.map((p) => ({ profile: p.ref, amount: p.price.amount, asset: p.price.asset,
        network: p.price.network, billingRule: p.price.billingRule })),
      page: "https://averray.com/pricing/"
    });
  }
});

test("site signals: robots permits public crawling, and excludes admin", async () => {
  const { route, response } = makeHarness();
  assert.equal(await route({ request: { method: "GET" }, response, pathname: "/robots.txt" }), true);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(response.body, "User-agent: *\nAllow: /\nDisallow: /admin/\nSitemap: https://averray.com/sitemap.xml\n");
  for (const pathname of ["/robots.txt", "/pricing", "/terms"]) {
    assert.equal(await route({ request: { method: "POST" }, response, pathname }), false);
  }
});

test("site signals: root, metrics, discovery and OpenAPI retain all public reads", async () => {
  const { route, response } = makeHarness();
  await route({ request: { method: "GET" }, response, pathname: "/" });
  const manifest = buildDiscoveryManifest();
  const document = JSON.parse(readFileSync(new URL("../../../../docs/api/openapi.json", import.meta.url), "utf8"));
  for (const path of ["/robots.txt", "/pricing", "/terms"]) {
    assert.ok(response.body.endpoints.includes(path), `root: ${path}`);
    assert.equal(metricPathLabel(path), path, `metrics: ${path}`);
    assert.ok(manifest.publicEndpoints.some((p) => p.method === "GET" && p.path === path), `discovery: ${path}`);
    assert.ok(document.paths[path]?.get, `OpenAPI: ${path}`);
    assert.deepEqual(document.paths[path].get.security, []);
    const removed = structuredClone(document);
    delete removed.paths[path];
    assert.ok(publicOpenApiErrors(removed).some((e) => e.includes(path)), `contract guard: ${path}`);
  }
  assert.ok(document.paths["/robots.txt"].get.responses["200"].content["text/plain"]);
  assert.ok(document.paths["/pricing"].get.responses["200"].content["application/json"]);
});

test("site signals: API llms includes pricing links on the configured host", async () => {
  const { route, response } = makeHarness({ publicBaseUrl: "https://api.example.test/" });
  await route({ request: { method: "GET" }, response, pathname: "/llms.txt" });
  for (const required of ["## Pricing", "https://api.example.test/pricing",
    "https://averray.com/pricing/", "## Terms", "https://averray.com/terms/", "https://api.example.test/terms", "No verdict, no charge. Inconclusive runs are not billed."]) {
    assert.ok(response.body.includes(required), required);
  }
});


test("terms: public API redirects to the canonical terms without approval-status wording", async () => {
  const { route, response } = makeHarness();
  assert.equal(await route({ request: { method: "GET" }, response, pathname: "/terms" }), true);
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, "https://averray.com/terms/");
  assert.equal(response.body, "");
  assert.equal(await route({ request: { method: "POST" }, response, pathname: "/terms" }), false);
  await route({ request: { method: "GET" }, response, pathname: "/llms.txt" });
  assert.doesNotMatch(response.body.split("## Terms")[1], /\b(?:draft|not approved|proposed|pending)\b/iu);
  const document = JSON.parse(readFileSync(new URL("../../../../docs/api/openapi.json", import.meta.url), "utf8"));
  assert.equal(document.paths["/terms"].get.responses["302"].headers.Location.schema.const, "https://averray.com/terms/");
});


test("terms: PUBLIC_COMPANIONS still requires the operation if discovery omits it", () => {
  const document = JSON.parse(readFileSync(new URL("../../../../docs/api/openapi.json", import.meta.url), "utf8"));
  delete document.paths["/terms"];
  const manifest = buildDiscoveryManifest();
  manifest.publicEndpoints = manifest.publicEndpoints.filter(({ path }) => path !== "/terms");
  assert.ok(publicOpenApiErrors(document, { manifest, inventory: [] }).some((error) => error.includes("/terms")));
});
