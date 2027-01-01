import type { Metadata } from "next";
import { Suspense } from "react";
import { PublicReceiptVerifier } from "@/components/verify/PublicReceiptVerifier";

export const metadata: Metadata = {
  title: "Averray · Verify receipt",
  description: "Independently verify a signed Averray receipt and its Polkadot Hub payout.",
};

export default function ReceiptsVerifyAliasPage() {
  return (
    <Suspense fallback={<VerifyFallback />}>
      <PublicReceiptVerifier />
    </Suspense>
  );
}

function VerifyFallback() {
  return (
    <main className="grid min-h-screen place-items-center bg-[var(--bg)] px-6 py-12">
      <p className="text-sm text-[var(--muted)]">Preparing the public receipt verifier…</p>
    </main>
  );
}
