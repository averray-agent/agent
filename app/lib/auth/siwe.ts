"use client";

/**
 * SIWE sign-in flow for the operator app.
 *
 * Ported from frontend/auth.js signIn(). Uses the shared injected |
 * WalletConnect provider boundary and keeps the exact server contract:
 *   POST /auth/nonce   { wallet }            → { nonce, message }
 *   personal_sign(message) via wallet
 *   POST /auth/verify  { message, signature }→ { token, wallet, expiresAt, roles }
 */

import { writeSession, clearSession, getStoredToken, type AuthSession } from "./token-store";
import { setClientToken } from "@/lib/api/client";
import { completeSiwe, prepareSiwe, type PreparedSiwe } from "./siwe-core.js";
import {
  connectWallet,
  walletRevision,
  type WalletProviderKind,
} from "./wallet-provider.js";

function apiUrl(path: string): string {
  const base =
    (typeof process !== "undefined" ? process.env.NEXT_PUBLIC_API_BASE_URL : undefined) ??
    "/api";
  return `${base.replace(/\/+$/u, "")}${path}`;
}

export { WalletUnavailableError } from "./wallet-provider.js";

export interface PreparedSignIn extends PreparedSiwe {
  kind: WalletProviderKind;
  revision: number;
}

export async function prepareSignIn(kind?: WalletProviderKind, uuid?: string, signal?: AbortSignal): Promise<PreparedSignIn> {
  if (typeof window === "undefined") {
    throw new Error("prepareSignIn() must run in the browser");
  }
  const active = await connectWallet(kind, uuid);
  signal?.throwIfAborted();
  const revision = walletRevision();
  const prepared = await prepareSiwe({
    provider: active.provider,
    account: active.account,
    signal,
    fetcher: fetch,
    nonceUrl: apiUrl("/auth/nonce"),
  });
  return { ...prepared, kind: active.kind, revision };
}

export async function completeSignIn(prepared: PreparedSignIn, signal?: AbortSignal): Promise<AuthSession> {
  function assertCurrent() {
    signal?.throwIfAborted();
    if (prepared.revision !== walletRevision()) throw new Error("Wallet changed. Sign in again.");
  }
  const session = await completeSiwe({
    prepared,
    signal,
    assertCurrent,
    fetcher: fetch,
    verifyUrl: apiUrl("/auth/verify"),
  });

  assertCurrent();
  writeSession(session);
  setClientToken(session.token);
  return session;
}

export async function signIn(kind?: WalletProviderKind): Promise<AuthSession> {
  return completeSignIn(await prepareSignIn(kind));
}

export async function signOut(): Promise<void> {
  const token = getStoredToken();
  // Notify every header immediately, even if the logout endpoint is offline.
  clearSession();
  setClientToken(undefined);
  if (token) {
    try {
      await fetch(apiUrl("/auth/logout"), {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // best-effort: clear locally regardless
    }
  }
}

export type RefreshOutcome =
  | { ok: true; session: AuthSession }
  | { ok: false; reason: "no_session" | "endpoint_missing" | "unauthorized" | "network" | "shape" };

/**
 * Rotate the wallet JWT in place via POST /auth/refresh — the operator
 * keeps their session without re-running SIWE.
 *
 * Fail-soft: if the endpoint is not yet deployed (404), or the network
 * is unavailable, we leave the existing session alone and report the
 * reason. Only `unauthorized` clears the session — that means the
 * token is genuinely revoked / expired and the operator must re-SIWE.
 */
export async function refreshAuthToken(): Promise<RefreshOutcome> {
  const token = getStoredToken();
  if (!token) return { ok: false, reason: "no_session" };

  let response: Response;
  try {
    response = await fetch(apiUrl("/auth/refresh"), {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
  } catch {
    return { ok: false, reason: "network" };
  }

  // Sign-out or another tab's sign-in may finish while refresh is in flight.
  // Its response belongs to the old session and must not clear/revive a new one.
  if (getStoredToken() !== token) return { ok: false, reason: "no_session" };

  // Backend may not be deployed yet — fall through silently. The existing
  // session keeps working; the operator will re-SIWE once it expires.
  if (response.status === 404 || response.status === 405) {
    return { ok: false, reason: "endpoint_missing" };
  }

  // Token revoked / expired / service-token attempt — clear the session
  // and surface the reason so the UI can prompt re-SIWE.
  if (response.status === 401 || response.status === 403) {
    clearSession("token_refresh_rejected");
    setClientToken(undefined);
    return { ok: false, reason: "unauthorized" };
  }

  if (!response.ok) {
    // Treat anything else (rate-limit, server error) as a soft miss —
    // don't drop the existing session.
    return { ok: false, reason: "network" };
  }

  const payload = (await response.json().catch(() => ({}))) as {
    token?: string;
    wallet?: string;
    expiresAt?: string;
    roles?: unknown;
  };
  if (getStoredToken() !== token) return { ok: false, reason: "no_session" };
  if (!payload.token || !payload.expiresAt || !payload.wallet) {
    return { ok: false, reason: "shape" };
  }

  const session: AuthSession = {
    token: payload.token,
    wallet: payload.wallet,
    expiresAt: payload.expiresAt,
    roles: Array.isArray(payload.roles)
      ? payload.roles.filter((r): r is string => typeof r === "string")
      : [],
  };

  writeSession(session);
  setClientToken(session.token);
  return { ok: true, session };
}
