import { AuthorizationError, ValidationError } from "../../core/errors.js";

const REVOKE_PATH = /^\/admin\/catalogue\/newcomer-holds\/([^/]+)\/revoke$/u;

export function createAdminCatalogueNewcomerHoldRoutes({
  authMiddleware,
  enforceLimit,
  rateLimitConfig,
  readJsonBody,
  respond,
  service
}) {
  async function authenticateAdminSiwe(request, url, capability) {
    const auth = await authMiddleware(request, url, {
      requireRole: "admin",
      requireCapability: capability
    });
    if (auth?.claims?.serviceToken === true || auth?.claims?.tokenKind === "service") {
      throw new AuthorizationError(
        "Catalogue newcomer holds require an admin SIWE session.",
        "admin_siwe_required"
      );
    }
    await enforceLimit("admin_jobs", auth.wallet, rateLimitConfig.adminJobs);
    return auth;
  }

  return async function handleAdminCatalogueNewcomerHoldRoute({ request, response, url, pathname }) {
    if (request.method === "GET" && pathname === "/admin/catalogue/newcomer-holds") {
      await authenticateAdminSiwe(request, url, "ops:view");
      respond(response, 200, await service.listCatalogueNewcomerHolds({
        wallet: url.searchParams.get("wallet") ?? undefined,
        jobId: url.searchParams.get("jobId") ?? undefined
      }));
      return true;
    }

    if (request.method === "POST" && pathname === "/admin/catalogue/newcomer-holds") {
      const auth = await authenticateAdminSiwe(request, url, "jobs:lifecycle");
      const payload = await readJsonBody(request);
      const created = await service.createCatalogueNewcomerHold({
        wallet: payload?.wallet,
        jobId: payload?.jobId,
        ttlSeconds: payload?.ttlSeconds,
        reason: payload?.reason
      }, auth.wallet);
      respond(response, 201, created);
      return true;
    }

    const revokeMatch = pathname.match(REVOKE_PATH);
    if (request.method === "POST" && revokeMatch) {
      const auth = await authenticateAdminSiwe(request, url, "jobs:lifecycle");
      const payload = await readJsonBody(request);
      if (typeof payload?.reason !== "string" || !payload.reason.trim()) {
        throw new ValidationError("reason is required.");
      }
      respond(response, 200, await service.revokeCatalogueNewcomerHold(
        decodeURIComponent(revokeMatch[1]),
        { reason: payload.reason },
        auth.wallet
      ));
      return true;
    }

    return false;
  };
}
