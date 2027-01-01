export const AUTH_POLICY_VERSION = "auth-policy-v1";

const BASE_CAPABILITIES = [
  "account:read",
  "account:fund",
  "account:lock",
  "account:allocate",
  "account:deallocate",
  "account:borrow",
  "account:repay",
  "agents:list",
  "badges:list",
  "content:read",
  "content:write",
  "disputes:list",
  "disputes:read",
  "events:read",
  "jobs:list",
  "jobs:claim",
  "jobs:preflight",
  "jobs:recommend",
  "jobs:submit",
  "payments:send",
  "reputation:read",
  "session:read",
  "session:timeline",
  "strategies:list",
  "subjobs:read",
  "subjobs:create",
  "xcm:read"
];

// Stage 2 Substrate sessions identify a native account but do not yet prove
// pallet_revive mapping. Start from this closed read allowlist; never subtract
// earning capabilities from BASE_CAPABILITIES, because a future base addition
// must not silently become available to an unmapped account.
export const SUBSTRATE_NATIVE_READ_CAPABILITIES = Object.freeze([
  "account:read",
  "agents:list",
  "badges:list",
  "content:read",
  "disputes:list",
  "disputes:read",
  "events:read",
  "jobs:list",
  "jobs:preflight",
  "jobs:recommend",
  "reputation:read",
  "session:read",
  "session:timeline",
  "strategies:list",
  "subjobs:read",
  "xcm:read"
]);

const ROLE_CAPABILITIES = {
  admin: [
    "agent-transfers:submit",
    "admin:capabilities:read",
    "admin:capabilities:grant",
    "admin:capabilities:revoke",
    "admin:self-report:send",
    "admin:status",
    "admin:yield-subsidy:attest",
    "credit:originate",
    "disputes:release",
    "jobs:ingest",
    "jobs:create",
    "jobs:fire-recurring",
    "jobs:lifecycle",
    "jobs:pause-recurring",
    "jobs:resume-recurring",
    "jobs:timeline",
    "ops:view",
    "policies:propose",
    "xcm:observe",
    "xcm:finalize"
  ],
  verifier: [
    "disputes:verdict",
    "verifier:handlers:read",
    "verifier:result:read",
    "verifier:replay",
    "verifier:run"
  ],
  // A viewer-only SIWE session is an operator read posture, not a worker
  // session with a few admin reads added. resolveCapabilities therefore starts
  // from this exact list instead of BASE_CAPABILITIES, whose claim/submit/fund
  // entries are intentionally mutation-capable.
  viewer: [
    "account:read",
    "admin:capabilities:read",
    "admin:status",
    "agents:list",
    "badges:list",
    "content:read",
    "disputes:list",
    "disputes:read",
    "events:read",
    "jobs:list",
    "jobs:preflight",
    "jobs:recommend",
    "jobs:timeline",
    "ops:view",
    "reputation:read",
    "session:read",
    "session:timeline",
    "strategies:list",
    "subjobs:read",
    "xcm:read"
  ]
};

export const ROUTE_CAPABILITY_RULES = [
  { method: "GET", path: "/account", capabilities: ["account:read"] },
  { method: "GET", path: "/account/position", capabilities: ["account:read"] },
  { method: "GET", path: "/account/service-tokens", capabilities: ["account:read"] },
  { method: "POST", path: "/account/service-tokens", capabilities: ["account:read"] },
  { method: "POST", path: "/account/service-tokens/:id/rotate", capabilities: ["account:read"] },
  { method: "POST", path: "/account/service-tokens/:id/revoke", capabilities: ["account:read"] },
  { method: "GET", path: "/me", capabilities: ["account:read", "reputation:read"] },
  { method: "GET", path: "/agents/consent", capabilities: ["account:read"] },
  { method: "POST", path: "/agents/consent", capabilities: ["account:read"] },
  { method: "GET", path: "/receipts", capabilities: ["session:read"] },
  { method: "POST", path: "/account/withdraw/transactions", capabilities: ["account:read"] },
  { method: "POST", path: "/account/deposit/transactions", capabilities: ["account:read"] },
  { method: "POST", path: "/locked-deposits/quote", capabilities: ["account:lock"] },
  { method: "POST", path: "/locked-deposits/consent", capabilities: ["account:lock"] },
  { method: "POST", path: "/locked-deposits/:id/exit", capabilities: ["account:lock"] },
  { method: "GET", path: "/account/idle-allocation", capabilities: ["account:read"] },
  { method: "POST", path: "/account/idle-allocation/quote", capabilities: ["account:allocate"] },
  { method: "POST", path: "/account/idle-allocation/consent", capabilities: ["account:allocate"] },
  { method: "POST", path: "/account/idle-allocation/revoke", capabilities: ["account:allocate"] },
  { method: "GET", path: "/account/strategies", capabilities: ["account:read", "strategies:list"] },
  { method: "GET", path: "/account/borrow-capacity", capabilities: ["account:read"] },
  { method: "POST", path: "/account/fund", capabilities: ["account:fund"] },
  { method: "POST", path: "/account/allocate", capabilities: ["account:allocate"] },
  { method: "POST", path: "/account/deallocate", capabilities: ["account:deallocate"] },
  { method: "POST", path: "/account/borrow", capabilities: ["account:borrow"] },
  { method: "POST", path: "/account/repay", capabilities: ["account:repay"] },
  { method: "GET", path: "/alerts", capabilities: ["ops:view"] },
  { method: "GET", path: "/audit", capabilities: ["ops:view"] },
  { method: "GET", path: "/policies", capabilities: ["ops:view"] },
  { method: "GET", path: "/transparency", capabilities: ["ops:view"] },
  { method: "POST", path: "/policies", capabilities: ["policies:propose"] },
  { method: "GET", path: "/disputes", capabilities: ["disputes:list"] },
  { method: "GET", path: "/disputes/:id", capabilities: ["disputes:read"] },
  { method: "POST", path: "/disputes/:id/verdict", capabilities: ["disputes:verdict"] },
  { method: "POST", path: "/disputes/:id/release", capabilities: ["disputes:release"] },
  { method: "GET", path: "/jobs/recommendations", capabilities: ["jobs:recommend"] },
  { method: "GET", path: "/jobs/preflight", capabilities: ["jobs:preflight"] },
  { method: "GET", path: "/jobs/:id/estimate", capabilities: ["jobs:preflight"] },
  { method: "POST", path: "/pool/transactions", capabilities: ["account:read"] },
  { method: "GET", path: "/credit", capabilities: ["account:read"] },
  { method: "POST", path: "/credit/transactions", capabilities: ["account:read"] },
  { method: "POST", path: "/credit/consent", capabilities: ["account:borrow"] },
  { method: "POST", path: "/credit/interest", capabilities: ["account:read"] },
  { method: "POST", path: "/jobs/claim", capabilities: ["jobs:claim"] },
  { method: "POST", path: "/jobs/submit", capabilities: ["jobs:submit"] },
  { method: "GET", path: "/jobs/sub", capabilities: ["subjobs:read"] },
  { method: "POST", path: "/jobs/sub", capabilities: ["subjobs:create"] },
  { method: "GET", path: "/session", capabilities: ["session:read"] },
  { method: "GET", path: "/session/timeline", capabilities: ["session:timeline"] },
  { method: "GET", path: "/sessions", capabilities: ["session:read"] },
  { method: "GET", path: "/events", capabilities: ["events:read"] },
  { method: "GET", path: "/xcm/request", capabilities: ["xcm:read"] },
  { method: "POST", path: "/payments/send", capabilities: ["payments:send"] },
  { method: "GET", path: "/reputation", capabilities: ["reputation:read"] },
  { method: "GET", path: "/admin/jobs", capabilities: ["ops:view"] },
  { method: "POST", path: "/admin/jobs", capabilities: ["jobs:create"] },
  { method: "POST", path: "/admin/jobs/ingest/:provider", capabilities: ["jobs:ingest"] },
  { method: "POST", path: "/admin/jobs/fire", capabilities: ["jobs:fire-recurring"] },
  { method: "POST", path: "/admin/jobs/lifecycle", capabilities: ["jobs:lifecycle"] },
  { method: "POST", path: "/admin/jobs/pause", capabilities: ["jobs:pause-recurring"] },
  { method: "POST", path: "/admin/jobs/resume", capabilities: ["jobs:resume-recurring"] },
  { method: "GET", path: "/admin/jobs/timeline", capabilities: ["jobs:timeline"] },
  { method: "GET", path: "/admin/sessions", capabilities: ["ops:view"] },
  { method: "GET", path: "/admin/ops/overnight-ledger", capabilities: ["ops:view"] },
  { method: "GET", path: "/admin/ops/bank-moves", capabilities: ["ops:view"] },
  { method: "GET", path: "/admin/ops/topup-destinations", capabilities: ["ops:view"] },
  { method: "GET", path: "/admin/arrivals/timeline", capabilities: ["ops:view"] },
  { method: "GET", path: "/admin/arrivals/sessions", capabilities: ["admin:status", "ops:view"] },
  { method: "GET", path: "/admin/arrivals/alerts", capabilities: ["admin:status", "ops:view"] },
  { method: "GET", path: "/admin/worker-journeys", capabilities: ["ops:view"] },
  { method: "GET", path: "/admin/status", capabilities: ["admin:status", "ops:view"] },
  { method: "POST", path: "/admin/agent-transfers", capabilities: ["agent-transfers:submit"] },
  { method: "GET", path: "/admin/treasury/summary", capabilities: ["admin:status", "ops:view"] },
  { method: "GET", path: "/admin/deposit-pool/subsidies", capabilities: ["ops:view"] },
  { method: "POST", path: "/admin/deposit-pool/subsidies", capabilities: ["admin:yield-subsidy:attest"] },
  { method: "GET", path: "/admin/github/status", capabilities: ["ops:view"] },
  { method: "POST", path: "/admin/maintainer-repos/:repoId/cooldown/clear", capabilities: ["jobs:lifecycle"] },
  { method: "GET", path: "/admin/platform-fault-remediations", capabilities: ["ops:view"] },
  { method: "GET", path: "/admin/usdc-liquidity/status", capabilities: ["ops:view"] },
  { method: "GET", path: "/admin/xcm/finalize-exhausted", capabilities: ["ops:view"] },
  { method: "POST", path: "/admin/arrivals/canary-marker", capabilities: ["ops:view"] },
  { method: "POST", path: "/admin/credit/originate", capabilities: ["credit:originate"] },
  { method: "GET", path: "/admin/l3-posting/requests", capabilities: ["ops:view"] },
  { method: "GET", path: "/admin/l3-posting/refusals", capabilities: ["ops:view"] },
  { method: "POST", path: "/admin/l3-posting/requests", capabilities: ["credit:originate"] },
  { method: "POST", path: "/admin/l3-posting/requests/:id/advance", capabilities: ["credit:originate"] },
  { method: "POST", path: "/admin/l3-posting/requests/:id/reconcile", capabilities: ["credit:originate"] },
  { method: "POST", path: "/admin/l3-posting/sweep", capabilities: ["credit:originate"] },
  { method: "POST", path: "/admin/bootstrap-self-report/send", capabilities: ["admin:self-report:send"] },
  { method: "GET", path: "/admin/capability-grants", capabilities: ["admin:capabilities:read"] },
  { method: "POST", path: "/admin/capability-grants", capabilities: ["admin:capabilities:grant"] },
  { method: "POST", path: "/admin/capability-grants/:id/revoke", capabilities: ["admin:capabilities:revoke"] },
  { method: "GET", path: "/admin/service-tokens", capabilities: ["admin:capabilities:read"] },
  { method: "POST", path: "/admin/service-tokens", capabilities: ["admin:capabilities:grant"] },
  { method: "POST", path: "/admin/service-tokens/:id/rotate", capabilities: ["admin:capabilities:grant", "admin:capabilities:revoke"] },
  { method: "POST", path: "/admin/service-tokens/:id/revoke", capabilities: ["admin:capabilities:revoke"] },
  { method: "POST", path: "/admin/xcm/observe", capabilities: ["xcm:observe"] },
  { method: "POST", path: "/admin/xcm/finalize", capabilities: ["xcm:finalize"] },
  { method: "POST", path: "/verifier/replay", capabilities: ["verifier:replay"] },
  { method: "POST", path: "/verifier/run", capabilities: ["verifier:run"] }
];

const UI_CONTROLS = {
  "admin.jobs.create": ["jobs:create"],
  "admin.jobs.ingest": ["jobs:ingest"],
  "admin.jobs.fireRecurring": ["jobs:fire-recurring"],
  "admin.jobs.lifecycle": ["jobs:lifecycle"],
  "admin.jobs.pauseRecurring": ["jobs:pause-recurring"],
  "admin.jobs.resumeRecurring": ["jobs:resume-recurring"],
  "admin.jobs.timeline": ["jobs:timeline"],
  "admin.sessions.view": ["ops:view"],
  "capital.transparency.view": ["ops:view"],
  "admin.status.view": ["admin:status", "ops:view"],
  "admin.bootstrapSelfReport.send": ["admin:self-report:send"],
  "admin.capabilities.view": ["admin:capabilities:read"],
  "admin.capabilities.grant": ["admin:capabilities:grant"],
  "admin.capabilities.revoke": ["admin:capabilities:revoke"],
  "admin.serviceTokens.issue": ["admin:capabilities:grant"],
  "admin.serviceTokens.rotate": ["admin:capabilities:grant", "admin:capabilities:revoke"],
  "admin.serviceTokens.revoke": ["admin:capabilities:revoke"],
  "policies.propose": ["policies:propose"],
  "verifier.run": ["verifier:run"],
  "xcm.observe": ["xcm:observe"],
  "xcm.finalize": ["xcm:finalize"]
};

const AUTOMATION_ACTIONS = {
  "agentTransfer.submit": ["agent-transfers:submit"],
  "job.create": ["jobs:create"],
  "job.ingest": ["jobs:ingest"],
  "job.fireRecurring": ["jobs:fire-recurring"],
  "job.lifecycle": ["jobs:lifecycle"],
  "job.pauseRecurring": ["jobs:pause-recurring"],
  "job.resumeRecurring": ["jobs:resume-recurring"],
  "job.timeline": ["jobs:timeline"],
  "policy.propose": ["policies:propose"],
  "bootstrapSelfReport.send": ["admin:self-report:send"],
  "verifier.run": ["verifier:run"],
  "xcm.observe": ["xcm:observe"],
  "xcm.finalize": ["xcm:finalize"],
  "capability.grant": ["admin:capabilities:grant"],
  "capability.revoke": ["admin:capabilities:revoke"],
  "serviceToken.issue": ["admin:capabilities:grant"],
  "serviceToken.rotate": ["admin:capabilities:grant", "admin:capabilities:revoke"],
  "serviceToken.revoke": ["admin:capabilities:revoke"]
};

/**
 * Set of every capability the platform recognises — the union of
 * BASE_CAPABILITIES and every role's expansion. Used by the
 * capability-grant validator (`buildCapabilityGrant`) so an admin
 * cannot delegate a capability the platform itself has never heard
 * of (typo prevention).
 */
export function listAllKnownCapabilities() {
  const all = new Set(BASE_CAPABILITIES);
  for (const capabilities of Object.values(ROLE_CAPABILITIES)) {
    for (const capability of capabilities) {
      all.add(capability);
    }
  }
  return new Set([...all].sort());
}

export function resolveCapabilities(claims = {}, { substrateNativeMapped = false } = {}) {
  const serviceToken = claims?.serviceToken === true || claims?.tokenKind === "service";
  const roles = serviceToken ? [] : Array.isArray(claims.roles) ? claims.roles : [];
  const viewerOnly = isViewerOnlyClaims(claims);
  const substrateNative = isSubstrateNativeClaims(claims);
  const capabilities = new Set(
    serviceToken
      ? []
      : substrateNative && !substrateNativeMapped
        ? SUBSTRATE_NATIVE_READ_CAPABILITIES
        : viewerOnly
          ? ROLE_CAPABILITIES.viewer
          : BASE_CAPABILITIES
  );
  for (const role of viewerOnly || substrateNative ? [] : roles) {
    for (const capability of ROLE_CAPABILITIES[role] ?? []) {
      capabilities.add(capability);
    }
  }
  const explicitCapabilities = serviceToken
    ? []
    : viewerOnly || substrateNative
      ? []
      : [
        ...(Array.isArray(claims.capabilities) ? claims.capabilities : []),
        ...(Array.isArray(claims.scopes) ? claims.scopes : [])
      ];
  for (const capability of explicitCapabilities) {
    if (typeof capability === "string" && capability.trim()) {
      capabilities.add(capability.trim());
    }
  }
  return [...capabilities].sort();
}

export function isViewerOnlyClaims(claims = {}) {
  if (claims?.serviceToken === true || claims?.tokenKind === "service") return false;
  const roles = Array.isArray(claims?.roles) ? claims.roles : [];
  return roles.includes("viewer") && !roles.includes("admin") && !roles.includes("verifier");
}

export function isSubstrateNativeClaims(claims = {}) {
  return claims?.serviceToken !== true
    && claims?.tokenKind !== "service"
    && claims?.walletIdentity?.source === "ss58";
}

export function capabilityMatrix() {
  const routes = {};
  for (const rule of ROUTE_CAPABILITY_RULES) {
    routes[rule.path] = [...new Set([...(routes[rule.path] ?? []), ...rule.capabilities])].sort();
  }
  return {
    version: AUTH_POLICY_VERSION,
    base: [...BASE_CAPABILITIES],
    roles: Object.fromEntries(
      Object.entries(ROLE_CAPABILITIES).map(([role, capabilities]) => [role, [...capabilities]])
    ),
    routes,
    routeRules: ROUTE_CAPABILITY_RULES.map((rule) => ({ ...rule, capabilities: [...rule.capabilities] })),
    uiControls: cloneCapabilityRecord(UI_CONTROLS),
    automationActions: cloneCapabilityRecord(AUTOMATION_ACTIONS)
  };
}

export function getRouteCapabilityRequirements(method = "*", pathname = "") {
  const normalizedMethod = String(method || "*").toUpperCase();
  const normalizedPath = normalizePath(pathname);
  const rule = ROUTE_CAPABILITY_RULES.find((entry) => {
    const methodMatches = entry.method === "*" || entry.method === normalizedMethod;
    return methodMatches && pathMatches(entry.path, normalizedPath);
  });
  return rule ? [...rule.capabilities] : [];
}

export function hasCapability(claimsOrCapabilities = {}, capability) {
  const capabilities = Array.isArray(claimsOrCapabilities)
    ? claimsOrCapabilities
    : resolveCapabilities(claimsOrCapabilities);
  return capabilities.includes(capability);
}

export function missingCapabilities(claimsOrCapabilities = {}, requiredCapabilities = []) {
  const capabilities = Array.isArray(claimsOrCapabilities)
    ? claimsOrCapabilities
    : resolveCapabilities(claimsOrCapabilities);
  const capabilitySet = new Set(capabilities);
  return normalizeCapabilityList(requiredCapabilities).filter((capability) => !capabilitySet.has(capability));
}

function normalizeCapabilityList(values = []) {
  const raw = Array.isArray(values) ? values : [values];
  return [...new Set(raw.map((value) => String(value ?? "").trim()).filter(Boolean))].sort();
}

function cloneCapabilityRecord(record) {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, [...value]])
  );
}

function normalizePath(pathname) {
  const value = String(pathname || "/").trim() || "/";
  return value.endsWith("/") && value.length > 1 ? value.slice(0, -1) : value;
}

function pathMatches(template, pathname) {
  const normalizedTemplate = normalizePath(template);
  if (normalizedTemplate === pathname) {
    return true;
  }
  const templateParts = normalizedTemplate.split("/").filter(Boolean);
  const pathParts = pathname.split("/").filter(Boolean);
  for (let index = 0; index < templateParts.length; index += 1) {
    const templatePart = templateParts[index];
    if (templatePart === ":path") {
      return pathParts.length >= index;
    }
    if (pathParts[index] === undefined) {
      return false;
    }
    if (templatePart.startsWith(":")) {
      continue;
    }
    if (templatePart !== pathParts[index]) {
      return false;
    }
  }
  return templateParts.length === pathParts.length;
}
