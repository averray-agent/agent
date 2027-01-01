"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { verifyPublicReceipt } from "@/lib/verify/public-receipt-verify.js";

type VerifyResult = Awaited<ReturnType<typeof verifyPublicReceipt>>;

export function PublicReceiptVerifier() {
  const params = useSearchParams();
  const initial = useMemo(() => {
    return params.get("receiptId")?.trim()
      || params.get("id")?.trim()
      || "";
  }, [params]);
  const [input, setInput] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<VerifyResult | null>(null);

  useEffect(() => {
    if (initial) setInput(initial);
  }, [initial]);

  async function onVerify(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const next = await verifyPublicReceipt({ input });
      setResult(next);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="min-h-screen bg-[var(--bg)] px-5 py-8 text-[var(--ink)] sm:px-8 sm:py-12">
      <div className="mx-auto grid w-full max-w-[920px] gap-5">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <Link className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--accent)]" href="/">
            Averray
          </Link>
          <span className="rounded-full border border-[var(--line)] bg-[var(--paper-solid)] px-3 py-1 text-xs font-semibold text-[var(--muted)]">
            Public receipt verifier
          </span>
        </header>

        <section className="rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--paper-solid)] p-6 shadow-[var(--shadow-sm)] sm:p-8">
          <p className="eyebrow">Read-only</p>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight sm:text-4xl">Verify a signed receipt</h1>
          <p className="mt-3 max-w-[62ch] text-sm leading-6 text-[var(--muted)]">
            Paste a signed Averray receipt, a receipt envelope, or a receipt id.
            This page checks the ES256 signature locally, then matches the
            settlement against EscrowCore on Polkadot Hub. Chain reads start
            with a PAPI smoldot light client and fall back to the public Hub
            Ethereum JSON-RPC when the light client cannot answer.
          </p>

          <form className="mt-6 grid gap-3" onSubmit={onVerify}>
            <label className="grid gap-2 text-sm font-semibold" htmlFor="receipt-input">
              Receipt JSON or id
              <textarea
                id="receipt-input"
                className="min-h-[220px] rounded-[var(--radius)] border border-[var(--line)] bg-[var(--bg)] px-3 py-3 font-mono text-xs leading-5 text-[var(--ink)]"
                value={input}
                onChange={(event) => setInput(event.target.value)}
                placeholder='{"schemaVersion":"averray.receipt-envelope.v1", ...} or 0x…'
                spellCheck={false}
              />
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <button
                className="inline-flex h-10 items-center justify-center rounded-[var(--radius)] bg-[var(--accent)] px-4 text-sm font-semibold text-white disabled:opacity-60"
                type="submit"
                disabled={busy || !input.trim()}
              >
                {busy ? "Verifying…" : "Verify receipt"}
              </button>
              <p className="m-0 text-xs text-[var(--muted)]">
                No wallet and no Averray account are required.
              </p>
            </div>
          </form>
        </section>

        {error ? (
          <ResultCard tone="bad" title="Could not verify" body={error} />
        ) : null}

        {result ? <VerificationReport result={result} /> : null}
      </div>
    </main>
  );
}

function VerificationReport({ result }: { result: VerifyResult }) {
  return (
    <section className="grid gap-4">
      <ResultCard
        tone={toneFor(result.overall)}
        title={titleFor(result.overall)}
        body={summaryFor(result)}
      />
      <FactCard
        title="1. Receipt signature"
        rows={[
          ["State", result.signature.state],
          ["Key", "kid" in result.signature ? result.signature.kid : "—"],
          ["Algorithm", "alg" in result.signature ? result.signature.alg : "—"],
          ["Signed at", "signedAt" in result.signature ? result.signature.signedAt : "—"],
          ["Detail", "error" in result.signature ? result.signature.error : "Canonical ES256 JWS checked against the published JWKS."],
        ]}
      />
      <FactCard
        title="Content address"
        rows={[
          ["State", result.contentAddress.state],
          ["Receipt id", "receiptId" in result.contentAddress ? String(result.contentAddress.receiptId) : String(result.document.receiptId ?? "—")],
          ["Detail", "error" in result.contentAddress ? result.contentAddress.error : ("detail" in result.contentAddress ? result.contentAddress.detail : "receiptId matches the canonical work-receipt hash.")],
        ]}
      />
      <FactCard
        title="2. On-chain payout"
        rows={[
          ["State", result.payout.state],
          ["Transaction", "txHash" in result.payout ? String(result.payout.txHash ?? "—") : "—"],
          ["Chain source", "sourceLabel" in result.payout ? String(result.payout.sourceLabel ?? "—") : "—"],
          ["Fallback reason", "fallbackReason" in result.payout ? String(result.payout.fallbackReason ?? "—") : "—"],
          ["USDC", "usdcNote" in result.payout ? String(result.payout.usdcNote ?? "—") : "—"],
          ["Detail", "error" in result.payout ? String(result.payout.error) : ("detail" in result.payout ? String(result.payout.detail) : "EscrowCore settlement matched the signed receipt.")],
        ]}
      />
    </section>
  );
}

function ResultCard({ tone, title, body }: { tone: "ok" | "bad" | "warn"; title: string; body: string }) {
  const border = tone === "ok" ? "border-[var(--accent)]" : tone === "bad" ? "border-[#9a4d11]" : "border-[var(--line)]";
  return (
    <section className={`rounded-[var(--radius-lg)] border ${border} bg-[var(--paper-solid)] p-5 shadow-[var(--shadow-sm)]`}>
      <h2 className="m-0 text-lg font-semibold">{title}</h2>
      <p className="mt-2 mb-0 text-sm leading-6 text-[var(--muted)]">{body}</p>
    </section>
  );
}

function FactCard({ title, rows }: { title: string; rows: Array<[string, string]> }) {
  return (
    <section className="rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--paper-solid)] p-5 shadow-[var(--shadow-sm)]">
      <h2 className="m-0 text-base font-semibold">{title}</h2>
      <dl className="mt-3 grid gap-2">
        {rows.map(([label, value]) => (
          <div key={label} className="grid gap-1 sm:grid-cols-[160px_minmax(0,1fr)]">
            <dt className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">{label}</dt>
            <dd className="m-0 break-all font-mono text-xs leading-5">{value || "—"}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function toneFor(state: string): "ok" | "bad" | "warn" {
  if (state === "verified") return "ok";
  if (state === "failed") return "bad";
  return "warn";
}

function titleFor(state: string) {
  if (state === "verified") return "Receipt verified";
  if (state === "failed") return "Receipt failed verification";
  if (state === "unsigned") return "Receipt is unsigned";
  if (state === "unavailable") return "Verification incomplete";
  return "Verification incomplete";
}

function summaryFor(result: VerifyResult) {
  if (result.overall === "verified") {
    return "The signature matches the published Averray key, and the on-chain payout matches this receipt.";
  }
  if (result.overall === "failed") {
    return "At least one independent check failed. Treat this receipt as unverified.";
  }
  if (result.overall === "unsigned") {
    return "This document has no signature, so Averray cannot attest it.";
  }
  return "One or more checks could not be completed. Retry when the public key set or chain source is reachable.";
}
