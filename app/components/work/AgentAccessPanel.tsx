"use client";

import { useMemo, useState } from "react";
import { Copy, KeyRound, ShieldAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { extractApiErrorMessage, swrFetcher } from "@/lib/api/client";
import { useBoundedApi } from "@/lib/api/hooks";
import { useAuth } from "@/lib/auth/use-auth";
import { WalletSignInFlow } from "@/components/auth/WalletSignInFlow";

type TokenRecord = {
  id: string;
  label: string | null;
  capabilities: string[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  status: string;
};

type TokenListResponse = {
  items: TokenRecord[];
  maxActive: number;
  defaultTtlSeconds: number;
  maxTtlSeconds: number;
};

type IssuedTokenResponse = {
  token?: string;
  warning?: string;
  tokenRecord?: TokenRecord;
};

const DEFAULT_TTL_DAYS = 7;
const MAX_TTL_DAYS = 30;

export function AgentAccessPanel() {
  const auth = useAuth();
  const listQuery = useBoundedApi<TokenListResponse>(
    auth.authenticated ? "/account/service-tokens" : null
  );
  const [label, setLabel] = useState("");
  const [ttlDays, setTtlDays] = useState(String(DEFAULT_TTL_DAYS));
  const [sessionRead, setSessionRead] = useState(false);
  const [sessionTimeline, setSessionTimeline] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const [issuedTokenId, setIssuedTokenId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<TokenRecord | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [rotateTarget, setRotateTarget] = useState<TokenRecord | null>(null);
  const [rotating, setRotating] = useState(false);

  const tokens = listQuery.data?.items ?? [];
  const maxActive = listQuery.data?.maxActive ?? 3;
  const activeCount = useMemo(
    () => tokens.filter((token) => token.status === "active" && !isExpired(token.expiresAt)).length,
    [tokens]
  );

  async function createToken(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCreating(true);
    setError(null);
    setCopied(false);
    try {
      const days = Number(ttlDays);
      if (!Number.isInteger(days) || days < 1 || days > MAX_TTL_DAYS) {
        throw new Error(`TTL must be a whole number of days from 1 to ${MAX_TTL_DAYS}.`);
      }
      const capabilities = [
        "jobs:list",
        "jobs:preflight",
        "jobs:claim",
        "jobs:submit",
        ...(sessionRead ? ["session:read"] : []),
        ...(sessionTimeline ? ["session:timeline"] : [])
      ];
      const issued = await swrFetcher<IssuedTokenResponse>([
        "/account/service-tokens",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            label: label.trim() || undefined,
            capabilities,
            ttlDays: days
          })
        }
      ]);
      if (!issued.token) {
        throw new Error("The server did not return a token secret.");
      }
      setIssuedToken(issued.token);
      setIssuedTokenId(issued.tokenRecord?.id ?? null);
      setLabel("");
      await listQuery.mutate();
    } catch (err) {
      setError(extractApiErrorMessage(err) ?? (err instanceof Error ? err.message : "Could not create the token."));
    } finally {
      setCreating(false);
    }
  }

  async function confirmRotate() {
    if (!rotateTarget) return;
    setRotating(true);
    setError(null);
    setCopied(false);
    try {
      const rotated = await swrFetcher<IssuedTokenResponse>([
        `/account/service-tokens/${encodeURIComponent(rotateTarget.id)}/rotate`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({})
        }
      ]);
      if (!rotated.token) {
        throw new Error("The server did not return a token secret.");
      }
      setIssuedToken(rotated.token);
      setIssuedTokenId(rotated.tokenRecord?.id ?? null);
      setRotateTarget(null);
      await listQuery.mutate();
    } catch (err) {
      setError(extractApiErrorMessage(err) ?? "Could not rotate the token.");
    } finally {
      setRotating(false);
    }
  }

  async function confirmRevoke() {
    if (!revokeTarget) return;
    setRevoking(true);
    setError(null);
    try {
      await swrFetcher([
        `/account/service-tokens/${encodeURIComponent(revokeTarget.id)}/revoke`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ note: "revoked from Agent access" })
        }
      ]);
      if (issuedTokenId && issuedTokenId === revokeTarget.id) {
        setIssuedToken(null);
        setIssuedTokenId(null);
      }
      setRevokeTarget(null);
      await listQuery.mutate();
    } catch (err) {
      setError(extractApiErrorMessage(err) ?? "Could not revoke the token.");
    } finally {
      setRevoking(false);
    }
  }

  async function copyIssuedToken() {
    if (!issuedToken) return;
    await navigator.clipboard.writeText(issuedToken);
    setCopied(true);
  }

  if (!auth.checked) {
    return <p className="text-sm text-[var(--muted)]">Checking wallet session…</p>;
  }

  if (!auth.authenticated) {
    return (
      <Card>
        <CardContent className="grid gap-4 p-6">
          <h1 className="text-3xl font-semibold tracking-tight">Agent access</h1>
          <p className="text-sm leading-relaxed text-[var(--muted)]">
            Sign in with your wallet to issue a restricted worker token for your own address.
          </p>
          <WalletSignInFlow onSignedIn={() => undefined} />
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="grid gap-6">
      <header className="grid gap-3">
        <p className="eyebrow">Account</p>
        <h1 className="text-4xl font-semibold tracking-tight">Agent access</h1>
        <p className="max-w-2xl text-sm leading-relaxed text-[var(--muted)]">
          Issue a restricted worker token so an AI agent can list, preflight, claim, and submit jobs
          without holding your wallet key. The token can act only as this wallet, and only with the
          capabilities you grant.
        </p>
      </header>

      <Card>
        <CardContent className="grid gap-5 p-6">
          <div className="flex items-start gap-3">
            <KeyRound className="mt-0.5 h-5 w-5 text-[var(--accent)]" />
            <div>
              <h2 className="text-lg font-semibold">Create a worker token</h2>
              <p className="mt-1 text-sm text-[var(--muted)]">
                Default lifetime is 7 days, maximum 30 days. This wallet can have {maxActive} active tokens.
                Currently active: {activeCount}.
              </p>
            </div>
          </div>
          <form className="grid gap-4" onSubmit={(event) => void createToken(event)}>
            <div className="grid gap-2">
              <Label htmlFor="agent-token-label">Label</Label>
              <Input
                id="agent-token-label"
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                placeholder="research-agent"
                maxLength={60}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="agent-token-ttl">TTL (days)</Label>
              <Input
                id="agent-token-ttl"
                type="number"
                min={1}
                max={MAX_TTL_DAYS}
                value={ttlDays}
                onChange={(event) => setTtlDays(event.target.value)}
              />
            </div>
            <fieldset className="grid gap-2">
              <legend className="font-[family-name:var(--font-display)] text-xs font-semibold uppercase tracking-[0.12em] text-[var(--muted)]">
                Optional session reads
              </legend>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={sessionRead}
                  onChange={(event) => setSessionRead(event.target.checked)}
                />
                session:read
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={sessionTimeline}
                  onChange={(event) => setSessionTimeline(event.target.checked)}
                />
                session:timeline
              </label>
            </fieldset>
            <p className="text-xs text-[var(--muted)]">
              Jobs capabilities jobs:list, jobs:preflight, jobs:claim, and jobs:submit are always included.
              Account, payment, withdrawal, admin, and wildcard capabilities are rejected.
            </p>
            <Button type="submit" disabled={creating || activeCount >= maxActive}>
              {creating ? "Creating…" : "Create token"}
            </Button>
          </form>
          {error ? <p className="text-sm text-[var(--danger, #9b2c2c)]">{error}</p> : null}
        </CardContent>
      </Card>

      {issuedToken ? (
        <Card>
          <CardContent className="grid gap-3 p-6">
            <div className="flex items-start gap-3">
              <ShieldAlert className="mt-0.5 h-5 w-5 text-[var(--accent)]" />
              <div>
                <h2 className="text-lg font-semibold">Copy this token now</h2>
                <p className="mt-1 text-sm text-[var(--muted)]">
                  You will not see this secret again. Store it in a secret manager before leaving this page.
                </p>
              </div>
            </div>
            <code className="block overflow-x-auto rounded-[var(--radius)] border border-[var(--line)] bg-[var(--paper)] p-3 text-xs">
              {issuedToken}
            </code>
            <div className="flex gap-2">
              <Button type="button" onClick={() => void copyIssuedToken()}>
                <Copy className="h-4 w-4" />
                {copied ? "Copied" : "Copy token"}
              </Button>
              <Button type="button" variant="secondary" onClick={() => { setIssuedToken(null); setIssuedTokenId(null); }}>
                I have stored it
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardContent className="grid gap-4 p-6">
          <h2 className="text-lg font-semibold">Issued tokens</h2>
          {listQuery.isLoading ? <p className="text-sm text-[var(--muted)]">Loading tokens…</p> : null}
          {tokens.length === 0 && !listQuery.isLoading ? (
            <p className="text-sm text-[var(--muted)]">No worker tokens have been issued for this wallet.</p>
          ) : null}
          <ul className="grid gap-3">
            {tokens.map((token) => (
              <li
                key={token.id}
                className="grid gap-2 rounded-[var(--radius)] border border-[var(--line)] p-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
              >
                <div className="grid gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong>{token.label || "Untitled token"}</strong>
                    <Badge>{token.status}{isExpired(token.expiresAt) ? " · expired" : ""}</Badge>
                  </div>
                  <p className="font-mono text-xs text-[var(--muted)]">{token.id}</p>
                  <p className="text-xs text-[var(--muted)]">
                    Expires {formatWhen(token.expiresAt)} · Created {formatWhen(token.createdAt)}
                    {token.lastUsedAt ? ` · Last used ${formatWhen(token.lastUsedAt)}` : ""}
                  </p>
                  <p className="text-xs text-[var(--muted)]">{token.capabilities.join(", ")}</p>
                </div>
                {token.status === "active" ? (
                  <div className="flex gap-2">
                    <Button type="button" variant="secondary" onClick={() => setRotateTarget(token)}>
                      Rotate
                    </Button>
                    <Button type="button" variant="destructive" onClick={() => setRevokeTarget(token)}>
                      Revoke
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>

      <Dialog open={Boolean(rotateTarget)} onOpenChange={(open) => { if (!open) setRotateTarget(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rotate this worker token?</DialogTitle>
            <DialogDescription>
              Rotating {rotateTarget?.label || rotateTarget?.id} issues a new secret and immediately
              invalidates the current one. Copy the new token when it appears; you will not see it again.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setRotateTarget(null)}>
              Cancel
            </Button>
            <Button type="button" disabled={rotating} onClick={() => void confirmRotate()}>
              {rotating ? "Rotating…" : "Rotate token"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(revokeTarget)} onOpenChange={(open) => { if (!open) setRevokeTarget(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Revoke this worker token?</DialogTitle>
            <DialogDescription>
              The agent using {revokeTarget?.label || revokeTarget?.id} will immediately lose access.
              This cannot be undone. Issue a new token if the agent still needs to work.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setRevokeTarget(null)}>
              Cancel
            </Button>
            <Button type="button" variant="destructive" disabled={revoking} onClick={() => void confirmRevoke()}>
              {revoking ? "Revoking…" : "Revoke token"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function isExpired(expiresAt: string | null) {
  return Boolean(expiresAt && Date.parse(expiresAt) <= Date.now());
}

function formatWhen(value: string | null) {
  if (!value) return "never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}
