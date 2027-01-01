import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";

const pageUrl = new URL("../../app/receipts/verify/page.tsx", import.meta.url);
const droppedAliasUrl = new URL("../../app/verify/page.tsx", import.meta.url);
const componentUrl = new URL("../../components/verify/PublicReceiptVerifier.tsx", import.meta.url);
const chainUrl = new URL("./chain-payout.js", import.meta.url);
const landingUrl = new URL("../../components/shell/RootEntry.tsx", import.meta.url);
const appPackageUrl = new URL("../../package.json", import.meta.url);

test("public receipt verifier lives only at /receipts/verify and reads the public RPC", async () => {
  const [page, component, chain, landing, appPackage] = await Promise.all([
    readFile(pageUrl, "utf8"),
    readFile(componentUrl, "utf8"),
    readFile(chainUrl, "utf8"),
    readFile(landingUrl, "utf8"),
    readFile(appPackageUrl, "utf8"),
  ]);

  await assert.rejects(() => access(droppedAliasUrl), /ENOENT/u);
  assert.match(page, /PublicReceiptVerifier/u);
  assert.doesNotMatch(page, /AuthedGuard/u);
  assert.match(component, /verifyPublicReceipt/u);
  assert.match(component, /https:\/\/eth-rpc\.polkadot\.io\//u);
  assert.match(component, /public RPC/u);
  assert.doesNotMatch(component, /smoldot|polkadot-api|light client/u);
  assert.match(chain, /readPayoutViaEthRpc/u);
  assert.doesNotMatch(chain, /smoldot|polkadot-api/u);
  assert.match(landing, /href="\/receipts\/verify"/u);
  assert.doesNotMatch(landing, /href="\/verify"/u);
  assert.doesNotMatch(appPackage, /polkadot-api|rxjs|smoldot/u);
});
