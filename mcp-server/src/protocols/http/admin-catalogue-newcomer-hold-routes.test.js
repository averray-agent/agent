import assert from "node:assert/strict";
import test from "node:test";

import { AuthorizationError } from "../../core/errors.js";
import { createAdminCatalogueNewcomerHoldRoutes } from "./admin-catalogue-newcomer-hold-routes.js";

const AUTH = {
  wallet: "0xadmin",
  claims: { roles: ["admin"], sub: "0xadmin" }
};

function makeHarness(overrides = {}) {
  const calls = [];
  const response = {};
  const route = createAdminCatalogueNewcomerHoldRoutes({
    authMiddleware: async (_request, _url, options) => {
      calls.push(["auth", options]);
      if (overrides.authError) throw overrides.authError;
      return overrides.auth ?? AUTH;
    },
    enforceLimit: async (bucket, key, limits) => {
      calls.push(["limit", { bucket, key, limits }]);
    },
    rateLimitConfig: { adminJobs: { windowMs: 10_000, max: 5 } },
    readJsonBody: async () => {
      calls.push(["body"]);
      return overrides.payload ?? {
        wallet: "0x1111111111111111111111111111111111111111",
        jobId: "held-job",
        ttlSeconds: 60,
        reason: "reserve"
      };
    },
    respond: (_response, statusCode, body) => {
      response.statusCode = statusCode;
      response.body = body;
    },
    service: {
      createCatalogueNewcomerHold: async (input, adminWallet) => {
        calls.push(["create", input, adminWallet]);
        if (overrides.createError) throw overrides.createError;
        return {
          holdId: "hold-1",
          wallet: input.wallet,
          jobId: input.jobId,
          expiresAt: "2026-08-13T13:00:00.000Z",
          status: "active"
        };
      },
      listCatalogueNewcomerHolds: async (filters) => {
        calls.push(["list", filters]);
        return { holds: [] };
      },
      revokeCatalogueNewcomerHold: async (holdId, input, adminWallet) => {
        calls.push(["revoke", holdId, input, adminWallet]);
        return { holdId, status: "revoked" };
      }
    }
  });
  return { calls, response, route };
}

test("create requires admin SIWE, jobs:lifecycle, and returns the hold", async () => {
  const h = makeHarness();
  const path = "/admin/catalogue/newcomer-holds";
  assert.equal(await h.route({
    request: { method: "POST" },
    response: h.response,
    pathname: path,
    url: new URL(`http://localhost${path}`)
  }), true);
  assert.deepEqual(h.calls[0], ["auth", { requireRole: "admin", requireCapability: "jobs:lifecycle" }]);
  assert.equal(h.response.statusCode, 201);
  assert.equal(h.response.body.holdId, "hold-1");
});

test("non-admin create is refused before the body is read", async () => {
  const h = makeHarness({
    authError: new AuthorizationError('Requires "admin" role.', "missing_role")
  });
  const path = "/admin/catalogue/newcomer-holds";
  await assert.rejects(
    () => h.route({
      request: { method: "POST" },
      response: h.response,
      pathname: path,
      url: new URL(`http://localhost${path}`)
    }),
    (error) => error.statusCode === 403 && error.code === "missing_role"
  );
  assert.equal(h.calls.some(([name]) => name === "body"), false);
});

test("service tokens cannot create newcomer holds", async () => {
  const h = makeHarness({
    auth: { wallet: "0xadmin", claims: { serviceToken: true, tokenKind: "service", roles: ["admin"] } }
  });
  const path = "/admin/catalogue/newcomer-holds";
  await assert.rejects(
    () => h.route({
      request: { method: "POST" },
      response: h.response,
      pathname: path,
      url: new URL(`http://localhost${path}`)
    }),
    (error) => error.statusCode === 403 && error.code === "admin_siwe_required"
  );
});

test("list uses ops:view and optional filters; revoke uses jobs:lifecycle", async () => {
  const list = makeHarness();
  const listPath = "/admin/catalogue/newcomer-holds";
  assert.equal(await list.route({
    request: { method: "GET" },
    response: list.response,
    pathname: listPath,
    url: new URL(`http://localhost${listPath}?wallet=0xabc&jobId=held-job`)
  }), true);
  assert.deepEqual(list.calls[0], ["auth", { requireRole: "admin", requireCapability: "ops:view" }]);
  assert.deepEqual(list.calls.find(([name]) => name === "list")[1], { wallet: "0xabc", jobId: "held-job" });

  const revoke = makeHarness({ payload: { reason: "done" } });
  const revokePath = "/admin/catalogue/newcomer-holds/hold-1/revoke";
  assert.equal(await revoke.route({
    request: { method: "POST" },
    response: revoke.response,
    pathname: revokePath,
    url: new URL(`http://localhost${revokePath}`)
  }), true);
  assert.deepEqual(revoke.calls[0], ["auth", { requireRole: "admin", requireCapability: "jobs:lifecycle" }]);
  assert.equal(revoke.response.body.status, "revoked");
});
